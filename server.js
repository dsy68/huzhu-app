const http = require('http');
const fs = require('fs');
const path = require('path');

// ============ 互济会管理系统（依据《互助互济会系统需求说明书 V0.6》）============
// 部署形态（12-factor：同一份代码，配置进环境变量）：
//   本地（无 DATABASE_URL）：Node 24 内置 node:sqlite，零依赖，文件 huzhu.db
//   云端（有 DATABASE_URL）：PostgreSQL（pg 驱动），数据存云端数据库，服务重启不丢
// 启动：node server.js  →  http://localhost:3000 或平台分配的域名（PORT 环境变量）
const PORT = process.env.PORT || 3000;
const USE_PG = !!process.env.DATABASE_URL;

// ---------- 数据库适配器：统一 API（exec / prepare().run|get|all）----------
const db = USE_PG ? makePgAdapter() : makeSqliteAdapter();

function makeSqliteAdapter() {
  const { DatabaseSync } = require('node:sqlite');
  const conn = new DatabaseSync(path.join(__dirname, 'huzhu.db'));
  return {
    exec(sql) { conn.exec(sql); },
    prepare(sql) {
      const st = conn.prepare(sql);
      return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) };
    },
  };
}

function makePgAdapter() {
  const { Pool } = require('pg'); // 云端才加载，本地保持零依赖
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  // 方言转换：? → $1..$n；datetime('localtime') → now()
  const toPg = (sql) => {
    let i = 0, out = sql.replace(/\?/g, () => '$' + (++i));
    return out.replace(/datetime\('localtime'\)/g, 'now()');
  };
  return {
    exec(sql) { return pool.query(toPg(sql)); },
    prepare(sql) {
      const text = toPg(sql);
      return {
        async run(...args) {
          const t = text.trim().toUpperCase();
          const s = t.startsWith('INSERT') ? text.trim() + ' RETURNING id' : text;
          const r = await pool.query(s, args);
          return { lastInsertRowid: r.rows[0] ? r.rows[0].id : undefined, changes: r.rowCount };
        },
        async get(...args) { const r = await pool.query(text, args); return r.rows[0]; },
        async all(...args) { const r = await pool.query(text, args); return r.rows; },
      };
    },
  };
}

// ---------- 建表（两种方言，仅 id 列与时间默认值不同）----------
const ID = USE_PG ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
const TS = USE_PG ? "TIMESTAMP DEFAULT now()" : "TEXT DEFAULT (datetime('localtime'))";
db.exec(`
CREATE TABLE IF NOT EXISTS company(
  id ${ID},
  code TEXT NOT NULL,          -- 公司两位代码（用于会员编号前缀，样表：070091）
  name TEXT NOT NULL,
  enabled INTEGER DEFAULT 1,
  created_at ${TS}
);
CREATE TABLE IF NOT EXISTS member(
  id ${ID},
  member_no TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, gender TEXT, birth_date TEXT,
  employee_no TEXT, company_id INTEGER NOT NULL, dept TEXT,
  join_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '正常',   -- 正常/调出/退休终止/死亡终止/离职退会
  created_at ${TS}
);
CREATE TABLE IF NOT EXISTS subsidy(
  id ${ID},
  apply_no TEXT UNIQUE NOT NULL,          -- ZB/ZF/QG/SW-序号
  subsidy_type TEXT NOT NULL,              -- 重病/自费/器官移植/死亡
  member_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL,
  hospital TEXT, diagnose TEXT,
  fee_date TEXT, fee_amount REAL DEFAULT 0,
  apply_amount REAL NOT NULL DEFAULT 5000,
  approve_amount REAL,                     -- 理事会批准金额（可低于申请）
  year INTEGER NOT NULL, quarter INTEGER NOT NULL,
  applicant_name TEXT, applicant_relation TEXT,  -- 死亡补助：领取人姓名/关系
  status TEXT NOT NULL DEFAULT '待审批',  -- 待审批/已批准/已发放/已驳回
  created_at ${TS},
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS fee_return(
  id ${ID},
  member_id INTEGER NOT NULL,
  company_id INTEGER NOT NULL,
  retire_date TEXT NOT NULL,
  full_years INTEGER NOT NULL,
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT '待审批',  -- 待审批/已到账
  created_at ${TS},
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS ledger(          -- 资金台账：按公司分账（独立核算）
  id ${ID},
  company_id INTEGER NOT NULL,
  type TEXT NOT NULL,                       -- 会费上缴收入/补助支出/会费返还支出
  amount REAL NOT NULL,
  ref_no TEXT, remark TEXT,
  created_at ${TS}
);
CREATE TABLE IF NOT EXISTS params(
  key TEXT PRIMARY KEY, value TEXT NOT NULL,
  updated_at ${TS},
  updated_by TEXT DEFAULT 'system'
);
`);

// ---------- 工具 ----------
const PARAMS_DEFAULT = {
  annual_fee: '50',        // 年会费金额
  subsidy_std: '5000',     // 补助标准（四类均 5000 元一次性）
  year_cap: '5000',        // 年度累计上限（三类合并计）
  retire_multiplier: '50', // 退休返还单价：取整年数 × 50
};
async function getParam(key) {
  const r = await db.prepare('SELECT value FROM params WHERE key=?').get(key);
  return r ? Number(r.value) : Number(PARAMS_DEFAULT[key]);
}
async function setParam(key, value, by) {
  await db.prepare(`INSERT INTO params(key,value,updated_at,updated_by) VALUES(?,?,datetime('localtime'),?)
   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('localtime'), updated_by=excluded.updated_by`).run(key, String(value), by || 'system');
  // 留痕：写一条 remark
  await db.prepare(`INSERT INTO ledger(company_id,type,amount,ref_no,remark,created_at) VALUES(0,'参数调整',0,?, ?, datetime('localtime'))`)
    .run(key, `参数 ${key}: ${value}（by ${by || 'system'}）`);
}
function quarterOf(d) { const m = d.getMonth(); return Math.floor(m / 3) + 1; }
function today() { return new Date().toISOString().slice(0, 10); }
// 取整年数（不满一年不计）：2015-03 → 2026-09 = 11
function fullYears(join, retire) {
  const a = new Date(join), b = new Date(retire);
  let months = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  if (b.getDate() < a.getDate()) months -= 1;
  return Math.max(0, Math.floor(months / 12));
}
async function nextMemberNo(companyId) {
  const c = await db.prepare('SELECT code FROM company WHERE id=?').get(companyId);
  if (!c) throw new Error('公司不存在');
  const n = (await db.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM member WHERE company_id=?').get(companyId)).n;
  return `${c.code}${String(n + 1).padStart(4, '0')}`;
}
async function nextApplyNo(type) {
  const p = { '重病': 'ZB', '自费': 'ZF', '器官移植': 'QG', '死亡': 'SW' }[type];
  const n = (await db.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM subsidy WHERE subsidy_type=?').get(type)).n;
  return `${p}-${String(n + 1).padStart(4, '0')}`;
}
function classError(res, code, msg) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: msg })); }

// ---------- 路由处理（async：兼容 pg 异步驱动）----------
const routes = [];

// 公司
routes.push(['GET', '/api/companies', async (q, body, res) => {
  const rows = await db.prepare(`SELECT c.*, (SELECT CAST(COUNT(*) AS INTEGER) FROM member m WHERE m.company_id=c.id AND m.status='正常') AS member_cnt FROM company c ORDER BY c.id`).all();
  res.end(JSON.stringify(rows));
}]);
routes.push(['POST', '/api/companies', async (q, body, res) => {
  if (!body.name || !body.code) return classError(res, 400, '公司名称与代码必填');
  const r = await db.prepare('INSERT INTO company(code,name,enabled) VALUES(?,?,1)').run(body.code, body.name);
  res.end(JSON.stringify({ id: r.lastInsertRowid, ok: true }));
}]);

// 会员
routes.push(['GET', '/api/members', async (q, body, res) => {
  let sql = `SELECT m.*, c.name AS company_name FROM member m JOIN company c ON c.id=m.company_id WHERE 1=1`;
  const args = [];
  if (q.company_id) { sql += ' AND m.company_id=?'; args.push(q.company_id); }
  if (q.status) { sql += ' AND m.status=?'; args.push(q.status); }
  if (q.q) { sql += ' AND (m.name LIKE ? OR m.member_no LIKE ?)'; args.push('%' + q.q + '%', '%' + q.q + '%'); }
  sql += ' ORDER BY m.member_no';
  res.end(JSON.stringify(await db.prepare(sql).all(...args)));
}]);
// 入会（FR-001）
routes.push(['POST', '/api/members', async (q, body, res) => {
  const need = ['company_id', 'name', 'gender', 'birth_date', 'dept'];
  for (const k of need) if (!body[k]) return classError(res, 400, `缺少字段：${k}`);
  const dup = await db.prepare(`SELECT id FROM member WHERE name=? AND company_id=? AND status!='离职退会'`).get(body.name, body.company_id);
  if (dup) return classError(res, 400, `已是会员，无需重复申请`);
  const no = await nextMemberNo(body.company_id);
  await db.prepare(`INSERT INTO member(member_no,name,gender,birth_date,employee_no,company_id,dept,join_date,status)
    VALUES(?,?,?,?,?,?,?,?, '正常')`)
    .run(no, body.name, body.gender, body.birth_date, body.employee_no || '', body.company_id, body.dept, today());
  // 工资代扣：在职即缴，入会当年生成缴费记录（会费收入计入本公司台账）
  const fee = await getParam('annual_fee');
  await db.prepare(`INSERT INTO ledger(company_id,type,amount,ref_no,remark,created_at) VALUES(?,?,?,?,'入会当年会费(工资代扣)',datetime('localtime'))`)
    .run(body.company_id, '会费上缴收入', fee, no);
  res.end(JSON.stringify({ member_no: no, ok: true }));
}]);
// 会员状态变更（退休/离职/调动/死亡终止）
routes.push(['POST', '/api/members/:id/status', async (q, body, res) => {
  const m = await db.prepare('SELECT * FROM member WHERE id=?').get(q.id);
  if (!m) return classError(res, 404, '会员不存在');
  const act = body.action;
  if (act === '离职') { await db.prepare(`UPDATE member SET status='离职退会' WHERE id=?`).run(m.id); }
  else if (act === '调动') {
    if (!body.to_company) return classError(res, 400, '缺少调入公司');
    await db.prepare(`UPDATE member SET status='正常', company_id=? WHERE id=?`).run(body.to_company, m.id); // 会籍连续
  }
  else return classError(res, 400, `不支持的动作：${act}`);
  res.end(JSON.stringify({ ok: true }));
}]);

// 补助申请（FR-006/FR-009：管理员代提交；四类共用接口）
routes.push(['POST', '/api/subsidy', async (q, body, res) => {
  const m = await db.prepare('SELECT m.*, c.name AS company_name FROM member m JOIN company c ON c.id=m.company_id WHERE m.id=?').get(body.member_id);
  if (!m) return classError(res, 404, '会员不存在');
  const type = body.subsidy_type;
  if (!['重病', '自费', '器官移植', '死亡'].includes(type)) return classError(res, 400, '补助类型不合法');
  const cap = await getParam('year_cap'), std = await getParam('subsidy_std');
  const now = new Date(), year = now.getFullYear(), quarter = quarterOf(now);

  if (type === '死亡') {
    // 已确认：在会死亡与退休后死亡均补；离职不补
    if (m.status === '离职退会') return classError(res, 400, '离职人员不予补助');
    if (['调出', '死亡终止'].includes(m.status)) return classError(res, 400, `当前状态（${m.status}）不予补助`);
    if (!body.applicant_name || !body.applicant_relation) return classError(res, 400, '死亡补助须填写领取人姓名与关系（亲属申请）');
  } else {
    if (m.status !== '正常') return classError(res, 400, `会员状态为${m.status}，仅在职在会会员可申请疾病补助`);
    // 当季度时效（FR-006：费用发生当季度内提交，跨季度不受理）
    const fd = new Date(body.fee_date);
    if (isNaN(fd)) return classError(res, 400, '费用发生日期不合法');
    if (fd.getFullYear() !== year || quarterOf(fd) !== quarter)
      return classError(res, 400, `须在费用发生当季度内申请（费用 ${body.fee_date} 属 ${fd.getFullYear()}年Q${quarterOf(fd)}，当前 ${year}年Q${quarter}）`);
    // 同类未结案拦截
    const open = await db.prepare(`SELECT id FROM subsidy WHERE member_id=? AND subsidy_type=? AND status='待审批'`).get(m.id, type);
    if (open) return classError(res, 400, '同类补助已有未结案申请，不可重复提交');
  }
  // 年度累计上限（三类合并计，领过一次即达上限）
  const used = (await db.prepare(`SELECT COALESCE(SUM(approve_amount),0) AS s FROM subsidy WHERE member_id=? AND year=? AND status IN('已批准','已发放')`).get(m.id, year)).s;
  if (used + std > cap) return classError(res, 400, `本年度累计补助已达 ${used} 元，年度上限 ${cap} 元封顶，不可再申请`);

  const no = await nextApplyNo(type);
  await db.prepare(`INSERT INTO subsidy(apply_no,subsidy_type,member_id,company_id,hospital,diagnose,fee_date,fee_amount,apply_amount,year,quarter,applicant_name,applicant_relation,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, '待审批')`)
    .run(no, type, m.id, m.company_id, body.hospital || '', body.diagnose || '', body.fee_date || '', body.fee_amount || 0, std, year, quarter, body.applicant_name || '', body.applicant_relation || '');
  res.end(JSON.stringify({ apply_no: no, apply_amount: std, ok: true }));
}]);

routes.push(['GET', '/api/subsidy', async (q, body, res) => {
  let sql = `SELECT s.*, m.name AS member_name, m.member_no, m.gender, m.birth_date, m.join_date, c.name AS company_name
    FROM subsidy s JOIN member m ON m.id=s.member_id JOIN company c ON c.id=s.company_id WHERE 1=1`;
  const args = [];
  if (q.company_id) { sql += ' AND s.company_id=?'; args.push(q.company_id); }
  if (q.status) { sql += ' AND s.status=?'; args.push(q.status); }
  if (q.type) { sql += ' AND s.subsidy_type=?'; args.push(q.type); }
  sql += ' ORDER BY s.id DESC';
  res.end(JSON.stringify(await db.prepare(sql).all(...args)));
}]);
// 审批（总公司管理员；理事会可批少于申请额）
routes.push(['POST', '/api/subsidy/:id/approve', async (q, body, res) => {
  const s = await db.prepare('SELECT * FROM subsidy WHERE id=?').get(q.id);
  if (!s || s.status !== '待审批') return classError(res, 400, '单据不存在或状态不允许审批');
  if (body.action === '驳回') { await db.prepare(`UPDATE subsidy SET status='已驳回' WHERE id=?`).run(s.id); }
  else {
    const amt = Number(body.approve_amount);
    if (!(amt >= 0)) return classError(res, 400, '批准金额不合法');
    await db.prepare(`UPDATE subsidy SET status='已批准', approve_amount=? WHERE id=?`).run(amt, s.id);
  }
  res.end(JSON.stringify({ ok: true }));
}]);
// 发放（财务：写台账；死亡→会籍终止）
routes.push(['POST', '/api/subsidy/:id/pay', async (q, body, res) => {
  const s = await db.prepare('SELECT * FROM subsidy WHERE id=?').get(q.id);
  if (!s || s.status !== '已批准') return classError(res, 400, '单据不存在或未批准');
  await db.prepare(`UPDATE subsidy SET status='已发放', paid_at=datetime('localtime') WHERE id=?`).run(s.id);
  await db.prepare(`INSERT INTO ledger(company_id,type,amount,ref_no,remark,created_at) VALUES(?,'补助支出',?,?,?, datetime('localtime'))`)
    .run(s.company_id, s.approve_amount, s.apply_no, `${s.subsidy_type}补助 ${s.apply_no}`);
  // 死亡补助发放后（在会死亡）：会籍终止
  if (s.subsidy_type === '死亡') {
    const m = await db.prepare('SELECT status FROM member WHERE id=?').get(s.member_id);
    if (m.status === '正常') await db.prepare(`UPDATE member SET status='死亡终止' WHERE id=?`).run(s.member_id);
  }
  res.end(JSON.stringify({ ok: true }));
}]);

// 会费返还（FR-004：退休=取整年×50；调动/离职不返还；公司管理员发起、总公司管理员审批）
routes.push(['POST', '/api/return', async (q, body, res) => {
  const m = await db.prepare('SELECT * FROM member WHERE id=?').get(body.member_id);
  if (!m) return classError(res, 404, '会员不存在');
  if (m.status === '离职退会') return classError(res, 400, '离职不予返还');
  if (m.status === '调出') return classError(res, 400, '系统内调动不予返还（会籍与待遇连续）');
  if (['死亡终止'].includes(m.status)) return classError(res, 400, '死亡终止不予返还');
  if (!body.retire_date) return classError(res, 400, '须填写退休时间');
  const years = fullYears(m.join_date, body.retire_date);
  const amount = years * (await getParam('retire_multiplier'));
  const r = await db.prepare(`INSERT INTO fee_return(member_id,company_id,retire_date,full_years,amount,status) VALUES(?,?,?,?,?, '待审批')`)
    .run(m.id, m.company_id, body.retire_date, years, amount);
  res.end(JSON.stringify({ id: r.lastInsertRowid, full_years: years, amount, ok: true }));
}]);
routes.push(['POST', '/api/return/:id/pay', async (q, body, res) => {
  const r = await db.prepare('SELECT f.*, m.name AS member_name FROM fee_return f JOIN member m ON m.id=f.member_id WHERE f.id=?').get(q.id);
  if (!r || r.status !== '待审批') return classError(res, 400, '单据不存在或状态不允许');
  await db.prepare(`UPDATE fee_return SET status='已到账', paid_at=datetime('localtime') WHERE id=?`).run(r.id);
  await db.prepare(`INSERT INTO ledger(company_id,type,amount,ref_no,remark,created_at) VALUES(?,'会费返还支出',?,?,?, datetime('localtime'))`)
    .run(r.company_id, r.amount, `RT-${r.id}`, `退休返还 ${r.member_name}（${r.full_years}年×${await getParam('retire_multiplier')}元）`);
  await db.prepare(`UPDATE member SET status='退休终止' WHERE id=?`).run(r.member_id); // R-07
  res.end(JSON.stringify({ ok: true }));
}]);
routes.push(['GET', '/api/return', async (q, body, res) => {
  let sql = `SELECT f.*, m.name AS member_name, m.member_no, m.join_date, c.name AS company_name
    FROM fee_return f JOIN member m ON m.id=f.member_id JOIN company c ON c.id=f.company_id WHERE 1=1`;
  const args = [];
  if (q.company_id) { sql += ' AND f.company_id=?'; args.push(q.company_id); }
  res.end(JSON.stringify(await db.prepare(sql + ' ORDER BY f.id DESC').all(...args)));
}]);

// 资金台账（按公司分账：FR-015）
routes.push(['GET', '/api/ledger', async (q, body, res) => {
  let sql = `SELECT l.*, c.name AS company_name FROM ledger l LEFT JOIN company c ON c.id=l.company_id WHERE l.type!='参数调整'`;
  const args = [];
  if (q.company_id) { sql += ' AND l.company_id=?'; args.push(q.company_id); }
  const rows = await db.prepare(sql + ' ORDER BY l.id DESC LIMIT 500').all(...args);
  const bal = {};
  for (const r of rows) {
    bal[r.company_id] = bal[r.company_id] || { company: r.company_name || '—', income: 0, outcome: 0, balance: 0 };
    if (r.type === '会费上缴收入') bal[r.company_id].income += Number(r.amount);
    else bal[r.company_id].outcome += Number(r.amount);   // 补助支出 / 会费返还支出
  }
  for (const k of Object.keys(bal)) bal[k].balance = bal[k].income - bal[k].outcome;
  res.end(JSON.stringify({ rows, balances: Object.values(bal) }));
}]);

// 表7 季度补助汇总表（17 列，样表口径复刻；本期唯一报表）
async function table7Rows(q) {
  const year = Number(q.year || new Date().getFullYear()), quarter = Number(q.quarter || quarterOf(new Date()));
  const companyId = q.company_id ? Number(q.company_id) : null;
  let sql = `SELECT m.id FROM member m WHERE 1=1`;
  const args = [];
  if (companyId) { sql += ' AND m.company_id=?'; args.push(companyId); }
  const members = await db.prepare(sql).all(...args);
  const out = [];
  for (const mem of members) {
    const m = await db.prepare(`SELECT m.*, c.name AS company_name FROM member m JOIN company c ON c.id=m.company_id WHERE m.id=?`).get(mem.id);
    const subs = await db.prepare(`SELECT * FROM subsidy WHERE member_id=? AND year=? AND quarter=? AND status IN('待审批','已批准','已发放')`).all(m.id, year, quarter);
    const by = (type, fn) => subs.reduce((t, s) => s.subsidy_type === type ? t + Number(fn === 'apply' ? s.apply_amount : (s.approve_amount || 0)) : t, 0);
    const sumA = ['重病', '自费', '器官移植', '死亡'].reduce((t, ty) => t + by(ty, 'apply'), 0);
    const sumB = ['重病', '自费', '器官移植', '死亡'].reduce((t, ty) => t + by(ty, 'approve'), 0);
    const age = m.birth_date ? Math.floor((Date.now() - new Date(m.birth_date)) / 31557600000) : '';
    out.push({
      工作单位: m.company_name, 年度: year, 季度: quarter, 会员编号: m.member_no, 姓名: m.name, 性别: m.gender,
      出生日期: m.birth_date, 年龄: age, 入会时间: m.join_date,
      申请重病补助金额: by('重病', 'apply'), 申请自费补助金额: by('自费', 'apply'), 申请器官移植补助金额: by('器官移植', 'apply'),
      申请补助合计金额: sumA,
      理事会批准重病补助金额: by('重病', 'approve'), 理事会批准自费补助金额: by('自费', 'approve'), 理事会批准器官移植补助金额: by('器官移植', 'approve'),
      理事会批准补助合计: sumB,
    });
  }
  return { year, quarter, rows: out };
}
routes.push(['GET', '/api/table7', async (q, body, res) => {
  res.end(JSON.stringify(await table7Rows(q)));
}]);
routes.push(['GET', '/api/table7.csv', async (q, body, res) => {
  // 同 table7，输出带 BOM 的 CSV（Excel 直接打开）
  const { year, quarter, rows } = await table7Rows(q);
  const header = ['工作单位', '年度', '季度', '会员编号', '姓名', '性别', '出生日期', '年龄', '入会时间',
    '申请重病补助金额', '申请自费补助金额', '申请器官移植补助金额', '申请补助合计金额',
    '理事会批准重病补助金额', '理事会批准自费补助金额', '理事会批准器官移植补助金额', '理事会批准补助合计'];
  const lines = [header.join(',')];
  for (const r of rows) lines.push(header.map(c => r[c] ?? '').join(','));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="table7-${year}Q${quarter}.csv"` });
  res.end('\uFEFF' + lines.join('\r\n'));
}]);

// 参数配置（FR-014：调整留痕）
routes.push(['GET', '/api/params', async (q, body, res) => {
  for (const k of Object.keys(PARAMS_DEFAULT)) {
    if (!(await db.prepare('SELECT key FROM params WHERE key=?').get(k))) await setParam(k, PARAMS_DEFAULT[k]);
  }
  res.end(JSON.stringify(await db.prepare('SELECT key,value,updated_at,updated_by FROM params ORDER BY key').all()));
}]);
routes.push(['POST', '/api/params', async (q, body, res) => {
  if (!body.key || body.value === undefined) return classError(res, 400, 'key/value 必填');
  await setParam(body.key, body.value, body.by || '总公司管理员');
  res.end(JSON.stringify({ ok: true }));
}]);

// ---------- 静态页面 ----------
const INDEX = path.join(__dirname, 'public', 'index.html');

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(INDEX));
  }
  const safeRun = (h, q, body) => Promise.resolve(h(q, body, res)).catch(e => { try { classError(res, 500, e.message); } catch (_) { } });
  for (const [m, p, h] of routes) {
    if (req.method === 'GET' && m === 'GET' && u.pathname === p) {
      return safeRun(h, Object.fromEntries(u.searchParams), {});
    }
    if (req.method === 'POST' && m === 'POST' && u.pathname === p) {
      return readBody(req, (body) => safeRun(h, Object.fromEntries(u.searchParams), body));
    }
  }
  // 带路径参数的：/api/subsidy/:id/approve、/api/subsidy/:id/pay、/api/return/:id/pay、/api/members/:id/status
  let mm;
  if (req.method === 'POST' && (mm = u.pathname.match(/^\/api\/subsidy\/(\d+)\/(approve|pay)$/))) {
    return readBody(req, (body) => safeRun(routes.find(r => r[1] === '/api/subsidy/:id/' + mm[2])[2], { id: mm[1] }, body));
  }
  if (req.method === 'POST' && (mm = u.pathname.match(/^\/api\/return\/(\d+)\/pay$/))) {
    return readBody(req, (body) => safeRun(routes.find(r => r[1] === '/api/return/:id/pay')[2], { id: mm[1] }, body));
  }
  if (req.method === 'POST' && (mm = u.pathname.match(/^\/api\/members\/(\d+)\/status$/))) {
    return readBody(req, (body) => safeRun(routes.find(r => r[1] === '/api/members/:id/status')[2], { id: mm[1] }, body));
  }
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not found: ' + req.method + ' ' + u.pathname }));
});

function readBody(req, cb) {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => { let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch (e) { } cb(body); });
}

// ---------- 种子数据（演示用）----------
async function seed() {
  if ((await db.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM company').get()).n > 0) return;
  const cs = [['01', '测试演示公司A（test-A）'], ['02', '测试演示公司B（test-B）']];
  for (const [code, name] of cs) await db.prepare('INSERT INTO company(code,name) VALUES(?,?)').run(code, name);
  const c1 = (await db.prepare(`SELECT id FROM company WHERE code='01'`).get()).id;
  const c2 = (await db.prepare(`SELECT id FROM company WHERE code='02'`).get()).id;
  const people = [
    [c1, '测试会员张一', '男', '1973-06-09', '测试一部', '2018-07-01'],
    [c1, '测试会员李二', '男', '1968-07-16', '测试一部', '2018-07-01'],
    [c1, '测试会员王三', '女', '1970-12-14', '测试二部', '2019-03-15'],
    [c1, '测试会员陈四', '女', '1989-09-05', '测试二部', '2020-01-10'],
    [c2, '测试会员赵五', '男', '1966-06-28', '测试一部', '2018-07-01'],
    [c2, '测试会员刘六', '女', '1976-03-29', '测试二部', '2019-03-15'],
  ];
  for (const [cid, name, g, b, d, j] of people) {
    const no = await nextMemberNo(cid);
    await db.prepare(`INSERT INTO member(member_no,name,gender,birth_date,company_id,dept,join_date,status) VALUES(?,?,?,?,?,?,?, '正常')`)
      .run(no, name, g, b, cid, d, j);
  }
  // 台账：各公司本年度上缴会费（会员数×50）
  for (const cid of [c1, c2]) {
    const n = (await db.prepare('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM member WHERE company_id=?').get(cid)).n;
    await db.prepare(`INSERT INTO ledger(company_id,type,amount,ref_no,remark,created_at) VALUES(?,'会费上缴收入',?,?,'本年度会费(工资代扣汇总)',datetime('localtime'))`).run(cid, n * 50, `SJTJ-2026-${cid}`);
  }
  console.log('种子数据已初始化');
}
(async () => {
  await seed();
  for (const k of Object.keys(PARAMS_DEFAULT)) {
    if (!(await db.prepare('SELECT key FROM params WHERE key=?').get(k))) await setParam(k, PARAMS_DEFAULT[k]);
  }
  server.listen(PORT, () => console.log(`互济会系统已启动: http://localhost:${PORT}（数据库: ${USE_PG ? 'PostgreSQL(云端)' : 'SQLite(本地 huzhu.db)'}）`));
})();
