// 수락산 동막골 자연휴양림 (수락휴) 매월 10일 14:00 자동 예약
// 1차 구현: 로그인 + 시간 동기화 + 후보 수집 + 14:00 정각 진입 + 우선순위 잡기
// NetFunnel handshake / 셀 클릭 흐름은 14:00 실전에서 검증 필요 (TODO 마크)

require('dotenv').config({ path: __dirname + '/.env' });
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');
const Tesseract = require('tesseract.js');
const { ROOMS, RULES, DAY_PRIORITY, scoreCandidate, isoWeek, isConsecutive } = require('./rooms');
const { applyMonthlyFilter, PRESETS } = require('./filters');

// ─── 환경 변수 / 동작 플래그 ─────────────────────────────────────
const USER_ID    = process.env.USER_ID;
const USER_PW    = process.env.USER_PW;
let   DRY_RUN    = (process.env.DRY_RUN || 'true').toLowerCase() === 'true';
const TEST_MODE  = (process.env.TEST_MODE || 'false').toLowerCase() === 'true';
const HEADLESS   = (process.env.HEADLESS || 'false').toLowerCase() === 'true';
const TARGET_MONTH = process.env.TARGET_MONTH || '';   // "2026-06" or empty (= next month)
const WINDOW_X   = parseInt(process.env.WINDOW_X || '0', 10);
const WINDOW_Y   = parseInt(process.env.WINDOW_Y || '0', 10);
const DISCORD    = process.env.DISCORD_WEBHOOK || '';
const HOLIDAY_KEY= process.env.HOLIDAY_API_KEY || '';

// 안전장치 (송파 테니스에서 학습): TEST_MODE는 DRY_RUN을 강제 true로 덮음
if (TEST_MODE && !DRY_RUN) {
    console.warn('[SAFETY] TEST_MODE=true → DRY_RUN을 강제 true로 덮음 (실제 예약 방지)');
    DRY_RUN = true;
}

// ─── 상수 ─────────────────────────────────────────────────────
const HMPG_ID  = RULES.HMPG_ID;
const ORIGIN   = 'https://www.foresttrip.go.kr';
const URLS = {
    main:        `${ORIGIN}/indvz/main.do?hmpgId=${HMPG_ID}`,
    login:       `${ORIGIN}/com/login.do?hmpgId=${HMPG_ID}&targetUrl=/indvz/main.do?hmpgId=${HMPG_ID}`,
    monthStatus: `${ORIGIN}/rep/or/sssn/monthRsrvtStatus.do?hmpgId=FRIP&menuId=001004`,
    fcfsEntry:   `${ORIGIN}/rep/or/sssn/fcfsRsrvtPssblGoodsDetls.do`,
};

const STATE_FILE = path.join(__dirname, 'state.json');
const LOG_DIR    = path.join(__dirname, 'logs');
const SHOTS_DIR  = path.join(__dirname, 'screenshots');
fs.mkdirSync(LOG_DIR,   { recursive: true });
fs.mkdirSync(path.join(SHOTS_DIR, 'reserved'), { recursive: true });
fs.mkdirSync(path.join(SHOTS_DIR, 'errors'),   { recursive: true });

// ─── 로깅 ─────────────────────────────────────────────────────
const KOR_DOW = ['일','월','화','수','목','금','토'];
function fmtTs(d = new Date()) {
    const z = (n) => String(n).padStart(2, '0');
    const kst = new Date(d.getTime() + 9 * 3600_000);
    return `${z(kst.getUTCFullYear() % 100)}-${z(kst.getUTCMonth() + 1)}-${z(kst.getUTCDate())}` +
           `(${KOR_DOW[kst.getUTCDay()]}) ${z(kst.getUTCHours())}:${z(kst.getUTCMinutes())}:${z(kst.getUTCSeconds())}`;
}
// 이용일 문자열 안의 YYYY.MM.DD에 요일 첨부 — "2026.05.09~2026.05.10" → "2026.05.09(토)~2026.05.10(일)"
function withDow(useDate) {
    if (!useDate) return useDate;
    return useDate.replace(/(\d{4})\.(\d{2})\.(\d{2})/g, (_, y, m, d) => {
        const dt = new Date(`${y}-${m}-${d}T00:00:00+09:00`);
        const dow = ['일','월','화','수','목','금','토'][dt.getDay()];
        return `${y}.${m}.${d}(${dow})`;
    });
}

// 파일명용 KST 타임스탬프: 260502_213045
function fmtFileTs(d = new Date()) {
    const z = (n) => String(n).padStart(2, '0');
    const k = new Date(d.getTime() + 9 * 3600_000);
    return `${z(k.getUTCFullYear()%100)}${z(k.getUTCMonth()+1)}${z(k.getUTCDate())}_`
         + `${z(k.getUTCHours())}${z(k.getUTCMinutes())}${z(k.getUTCSeconds())}`;
}
// 당일+어제만 유지. 어제 00:00 (KST) 이전 파일 삭제
function purgeOldScreenshots() {
    const now = new Date();
    const kst = new Date(now.getTime() + 9 * 3600_000);
    const yesterdayKstMidnight = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate() - 1) - 9 * 3600_000;
    const dirs = [
        path.join(SHOTS_DIR, 'reserved'),
        path.join(SHOTS_DIR, 'errors'),
        path.join(SHOTS_DIR, 'live-reserve'),
        path.join(SHOTS_DIR, 'probe'),
    ];
    let purged = 0;
    for (const d of dirs) {
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
            const fp = path.join(d, f);
            try {
                const st = fs.statSync(fp);
                if (st.isFile() && st.mtimeMs < yesterdayKstMidnight) { fs.unlinkSync(fp); purged++; }
            } catch {}
        }
    }
    return purged;
}
// cmd `>> monthly.log`가 FILE_SHARE_READ만 허용하므로 Node-side 파일은 분리 (Hunt의 live-reserve.log 패턴과 동일)
//   monthly.log    = run.bat의 `>>` 리다이렉트 (stdout/stderr 풀 캡처)
//   index.log      = log() 구조화 라인만 (수동 실행 시에도 보존)
function log(msg) {
    const line = `[${fmtTs()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(path.join(LOG_DIR, 'index.log'), line + '\n');
}

async function notify(text) {
    if (!DISCORD) return;
    try {
        const body = JSON.stringify({ content: `[🌲 Forest] ${text}` });
        await fetch(DISCORD, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    } catch (e) { /* ignore */ }
}

// ─── 상태 영속 ─────────────────────────────────────────────────
function loadState() {
    if (!fs.existsSync(STATE_FILE)) return { reservations: [] };
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); }
    catch { return { reservations: [] }; }
}
function saveState(s) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// ─── 시간 동기화 ───────────────────────────────────────────────
function syncServerOffset() {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const req = https.request(URLS.main, { method: 'HEAD' }, (res) => {
            const t1 = Date.now();
            const serverDate = res.headers['date'];
            if (!serverDate) return resolve(0);
            const serverMs = new Date(serverDate).getTime();
            const localMid = (t0 + t1) / 2;
            const offset = serverMs - localMid;   // 서버 - 로컬
            log(`서버 시간 오프셋: ${offset.toFixed(0)}ms`);
            resolve(offset);
        });
        req.on('error', () => resolve(0));
        req.end();
    });
}

// ─── 공휴일 조회 (data.go.kr 특일정보) ─────────────────────────
async function fetchHolidays(year, month) {
    if (!HOLIDAY_KEY) return new Set();
    const url = `https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo`
        + `?serviceKey=${HOLIDAY_KEY}&solYear=${year}&solMonth=${String(month).padStart(2, '0')}`;
    try {
        const xml = await new Promise((resolve, reject) => {
            https.get(url, (res) => {
                let data = ''; res.on('data', c => data += c); res.on('end', () => resolve(data));
            }).on('error', reject);
        });
        const set = new Set();
        const re = /<locdate>(\d{8})<\/locdate>[\s\S]*?<isHoliday>([YN])<\/isHoliday>/g;
        let m; while ((m = re.exec(xml))) {
            if (m[2] === 'Y') {
                const d = m[1];
                set.add(`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}`);
            }
        }
        // 일요일 공휴일 → 다음 월요일 대체공휴일 자동 추가 (API가 안 주므로 보정)
        const added = [];
        for (const ymd of [...set]) {
            const dt = new Date(ymd + 'T00:00:00Z');
            if (dt.getUTCDay() === 0) {
                const next = new Date(dt.getTime() + 86400_000);
                const nextYmd = `${next.getUTCFullYear()}-${String(next.getUTCMonth()+1).padStart(2,'0')}-${String(next.getUTCDate()).padStart(2,'0')}`;
                if (!set.has(nextYmd)) { set.add(nextYmd); added.push(nextYmd); }
            }
        }
        if (added.length) log(`  대체공휴일 보정: ${added.join(', ')}`);
        log(`공휴일 ${year}-${month}: ${[...set].sort().join(', ') || '(없음)'}`);
        return set;
    } catch (e) {
        log(`공휴일 API 실패: ${e.message}`);
        return new Set();
    }
}

// ELIGIBLE_KINDS — Hunt 트랙(live-reserve.js)과 동일 정책: 토(saturday) / 공휴일+다음날휴일(holiday)만.
//   금(friday) / 공휴일+다음날영업일(holidayLone) 후보 단계에서부터 제외.
const ELIGIBLE_KINDS = new Set(['saturday', 'holiday']);

// ─── 후보 날짜 산출 ─────────────────────────────────────────────
//   regularClosed(date): 휴양림별 정기휴무 (PRESETS에서 주입)
function buildDateCandidates(year, month, holidays, regularClosed) {
    const candidates = [];
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const ymdOf = (dt) => `${dt.getUTCFullYear()}-${String(dt.getUTCMonth()+1).padStart(2,'0')}-${String(dt.getUTCDate()).padStart(2,'0')}`;
    const isOff = (dt) => {
        const dw = dt.getUTCDay();
        return dw === 0 || dw === 6 || holidays.has(ymdOf(dt));
    };
    for (let d = 1; d <= last; d++) {
        const date = new Date(Date.UTC(year, month - 1, d));
        const ymd  = ymdOf(date);
        const isHoliday = holidays.has(ymd);
        const yesterdayIsHoliday = holidays.has(ymdOf(new Date(date.getTime() - 86400_000)));
        if (regularClosed && regularClosed(date, { isHoliday, yesterdayIsHoliday })) continue;
        const dow  = date.getUTCDay();   // 0=일 ... 6=토
        const nextOff = isOff(new Date(date.getTime() + 86400_000));
        let dayKind = 'other';
        if (dow === 6) dayKind = 'saturday';
        else if (dow === 5 && !isHoliday) dayKind = 'friday';
        else if (isHoliday) {
            if (dow === 0 && !nextOff) continue;   // 일+공휴일+다음날 영업일 = 제외
            dayKind = nextOff ? 'holiday' : 'holidayLone';
        }
        if (!ELIGIBLE_KINDS.has(dayKind)) continue;   // saturday/holiday만 통과
        candidates.push({ ymd, dow, dayKind, isoWeek: isoWeek(date) });
    }
    return candidates;
}

// ─── 1차: 로그인 ───────────────────────────────────────────────
async function login(page) {
    log('메인 워밍업');
    await page.goto(`${ORIGIN}/main.do`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(800);
    log('로그인 페이지 진입');
    await page.goto(URLS.login, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(500);
    // 이미 세션 살아있으면 → 메인으로 리다이렉트되어 #mmberId 안 뜸
    const alreadyLoggedIn = await page.locator('a:has-text("로그아웃")').first().isVisible().catch(() => false);
    if (alreadyLoggedIn) { log('  세션 유지됨 (재로그인 생략)'); return; }
    // mmberId가 안 보이면 메인 리다이렉트 후일 수도 있음 → 한 번 더 명시적으로 로그인 페이지로
    if (!(await page.locator('#mmberId').first().isVisible().catch(() => false))) {
        await page.goto(URLS.login, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(500);
    }
    await page.waitForSelector('#mmberId', { timeout: 15000 });
    await page.fill('#mmberId', USER_ID);
    await page.fill('#gnrlMmberPssrd', USER_PW);
    await Promise.all([
        page.waitForLoadState('domcontentloaded'),
        page.click('input.loginBtn[type="submit"]'),
    ]);
    await page.waitForTimeout(1500);   // 로그인 후 메인 로드 + 세션 쿠키 안착 대기
    const loggedIn = await page.locator('a:has-text("로그아웃")').first().isVisible().catch(() => false);
    if (!loggedIn) {
        const url = page.url();
        const errText = await page.locator('.error, .alert, .red').allInnerTexts().catch(() => []);
        throw new Error(`로그인 실패. URL=${url} 메시지=${errText.join(' | ') || '(없음)'}`);
    }
    log('로그인 성공');
}

// goto 백오프 재시도 (사이트 RST 대응)
async function safeGoto(page, url, label) {
    const backoffs = [2000, 5000, 12000];
    for (let i = 0; i <= backoffs.length; i++) {
        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
            return true;
        } catch (e) {
            log(`!! goto ${label} 시도 ${i+1} 실패: ${e.message.split('\n')[0]}`);
            if (i === backoffs.length) return false;
            log(`   ${backoffs[i]/1000}초 대기 후 재시도...`);
            await page.waitForTimeout(backoffs[i]);
        }
    }
    return false;
}

// ─── 2차: 월별현황 페이지 진입 + 수락휴 필터 ───────────────────
async function openMonthlyStatus(page, year, month) {
    log(`월별현황 진입: ${year}-${month}`);
    const ok = await safeGoto(page, URLS.monthStatus, 'monthRsrvtStatus');
    if (!ok) {
        log('  goto 모두 실패 — page.reload fallback');
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    await page.waitForTimeout(1500);

    const yearMonth = `${year}${String(month).padStart(2, '0')}`;
    await applyMonthlyFilter(page, { yearMonth, ...PRESETS.suraksan });
    log('월별현황 캘린더 로드 확인 (수락휴)');
}

// ─── 3차: 캘린더 파싱 — div.list_left ul li (라벨) ↔ #dayListTbody tr (셀) 인덱스 매칭
async function collectCalendar(page, year, month) {
    return await page.evaluate(({ year, month }) => {
        const ymPrefix = `${year}${String(month).padStart(2, '0')}`;
        const leftRoot = document.querySelector('div.list_left') || document;
        const labelEls = [...leftRoot.querySelectorAll('a[href="#dtlView"][title]')];
        const labelLis = labelEls.map(a => a.closest('li')).filter(Boolean);
        const titles = labelLis.map(li => li.querySelector('a[href="#dtlView"][title]').getAttribute('title') || '');
        const rightRows = [...document.querySelectorAll('#dayListTbody > tr')];
        const out = [];
        for (let i = 0; i < Math.min(titles.length, rightRows.length); i++) {
            const roomLabel = titles[i];
            const dateMap = {};
            rightRows[i].querySelectorAll('a.rsrvtSelectBtn[data-no-1]').forEach(cellA => {
                const dateStr = cellA.getAttribute('data-no-1');
                if (!dateStr || !dateStr.startsWith(ymPrefix)) return;
                const span = cellA.querySelector('span');
                const status = (span?.innerText || cellA.innerText || '').trim();
                const ymd = `${dateStr.slice(0,4)}-${dateStr.slice(4,6)}-${dateStr.slice(6,8)}`;
                dateMap[ymd] = { status, dataNo: cellA.getAttribute('data-no') || null, dataNo1: dateStr, rowIdx: i };
            });
            if (Object.keys(dateMap).length === 0) continue;
            out.push({ roomLabel, dateMap, rowIdx: i });
        }
        return out;
    }, { year, month });
}

// "[건물]건물명 NN호 (...)"  또는 "[건물]NN호 ..."
function matchRoom(roomLabel) {
    const m = roomLabel.match(/\[(\S+?)\][^[\d]*?(\d+)호/);
    if (!m) return null;
    const building = m[1];
    const roomNo   = parseInt(m[2], 10);
    return ROOMS.find(r => r.building === building && r.roomNo === roomNo) || null;
}

// ─── 4차: 후보 리스트 빌드 + 점수 ─────────────────────────────
//   dateCandidates는 이미 buildDateCandidates에서 ELIGIBLE_KINDS로 거른 상태
function buildCandidates(calendar, dateCandidates) {
    const list = [];
    for (const { roomLabel, dateMap, rowIdx } of calendar) {
        const room = matchRoom(roomLabel);
        if (!room) continue;
        for (const dc of dateCandidates) {
            const cell = dateMap[dc.ymd];
            if (!cell) continue;
            const status = cell.status;
            if (status !== '예' && status !== '대') continue;
            list.push({
                room, ymd: dc.ymd, dayKind: dc.dayKind, weekKey: dc.weekKey || dc.isoWeek,
                status, statusBonus: status === '예' ? 0 : -50,
                roomLabel, rowIdx,
                dataNo: cell.dataNo, dataNo1: cell.dataNo1,
            });
        }
    }
    return list;
}

// ─── 5차: 정각 대기 — −60s/−10s/−5s/−1s/−500ms/−100ms 마일스톤 로그 + −500ms부터 10ms 폴링 ──
async function waitUntilOpen(serverOffset, openMs) {
    if (TEST_MODE) {
        log('[TEST_MODE] 5초 후 진입');
        await new Promise(r => setTimeout(r, 5000));
        return;
    }
    const start = Date.now();
    const initRemain = openMs - (Date.now() + serverOffset);
    if (initRemain <= 0) {
        log(`!! 정각이 이미 ${(-initRemain / 1000).toFixed(1)}초 지났음 — 폴링 검증 안 됨. .env의 OPEN_HOUR/OPEN_MIN을 미래 시각으로 조정 후 재실행하세요.`);
        return;
    }
    log(`▶ 정각 대기 시작. 목표: ${new Date(openMs).toLocaleString('ko-KR')} / 남은 ${(initRemain / 1000).toFixed(1)}초 / 서버 오프셋 ${serverOffset.toFixed(0)}ms`);
    const milestones = [60_000, 30_000, 10_000, 5_000, 1_000, 500, 100];
    let nextMsIdx = 0;
    while (true) {
        const now = Date.now() + serverOffset;
        const remain = openMs - now;
        if (remain <= 0) {
            log(`▶ 정각 도달! 대기 ${(Date.now() - start)}ms, 정각 대비 오차 ${(-remain).toFixed(0)}ms`);
            return;
        }
        // 다음 마일스톤 통과 시 로그
        while (nextMsIdx < milestones.length && remain <= milestones[nextMsIdx]) {
            log(`  T-${remain.toFixed(0)}ms (now=${new Date(now).toISOString().slice(11, 23)})`);
            nextMsIdx++;
        }
        if (remain > 60_000)      await new Promise(r => setTimeout(r, 30_000));
        else if (remain > 5_000)  await new Promise(r => setTimeout(r, 1_000));
        else if (remain > 500)    await new Promise(r => setTimeout(r, 100));
        else                      await new Promise(r => setTimeout(r, 10));
    }
}

// ─── CAPTCHA OCR ──────────────────────────────────────────────
// #captchaImg: <img src="/rep/cm/captchaImg.do?_csrf=...&rand=..."> — 매 새로고침마다 변경
async function solveCaptcha(page, attempt = 1) {
    const img = await page.locator('#captchaImg').first();
    const buf = await img.screenshot({ omitBackground: false });
    fs.writeFileSync(path.join(SHOTS_DIR, 'errors', `${fmtFileTs()}_captcha_a${attempt}.png`), buf);
    const psmModes = [7, 8, 13];
    const results = await Promise.all(psmModes.map(async psm => {
        const { data } = await Tesseract.recognize(buf, 'eng', {
            langPath: __dirname, cachePath: __dirname,
            tessedit_char_whitelist: '0123456789',
            tessedit_pageseg_mode: String(psm),
            psm,
        });
        return { psm, raw: (data.text || '').replace(/\D/g, '') };
    }));
    log(`  CAPTCHA OCR(${attempt}): ${results.map(r => `psm${r.psm}="${r.raw}"`).join(' | ')}`);
    const counts = {};
    for (const r of results) if (r.raw.length === 6) counts[r.raw] = (counts[r.raw] || 0) + 1;
    const majority = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (majority && majority[1] >= 2) { log(`    → 다수결 채택: ${majority[0]}`); return majority[0]; }
    const six = results.find(r => r.raw.length === 6);
    if (six) return six.raw;
    const longer = results.find(r => r.raw.length > 6);
    if (longer) return longer.raw.slice(0, 6);
    return null;
}

async function refreshCaptcha(page) {
    try {
        const btn = page.locator('#clickRefreshBtn').first();
        if (await btn.count()) {
            await btn.click({ timeout: 2000 });
            await page.waitForTimeout(600);
            return;
        }
    } catch {}
    await page.evaluate(() => {
        const img = document.querySelector('#captchaImg');
        if (img) {
            const u = new URL(img.src, location.origin);
            u.searchParams.set('rand', Math.random().toString());
            img.src = u.toString();
        }
    });
    await page.waitForTimeout(600);
}

// ─── 6차: 한 후보 예약 시도 ───────────────────────────────────
// 정책: 예약(결제대기내역 도달)까지만. 결제는 사용자가 수동으로 익일 23:00 전까지.
async function tryReserve(page, cand) {
    const tag = `[${cand.room.building} ${cand.room.roomNo}호 ${cand.room.name} / ${cand.ymd}]`;
    log(`${tag} 예약 시도 (status=${cand.status})`);

    if (DRY_RUN) {
        log(`${tag} DRY_RUN — 실제 예약 스킵`);
        return { ok: true, dryRun: true };
    }

    // (1) 캘린더 셀 클릭 — data-no(dataNo) + data-no-1(dataNo1) 정확 매칭
    const aLoc = cand.dataNo
        ? page.locator(`a.rsrvtSelectBtn[data-no="${cand.dataNo}"][data-no-1="${cand.dataNo1}"]`).first()
        : page.locator(`#dayListTbody > tr:nth-child(${cand.rowIdx + 1}) a.rsrvtSelectBtn[data-no-1="${cand.dataNo1}"]`).first();
    if (!(await aLoc.count())) throw new Error(`셀 못 찾음: dataNo=${cand.dataNo} dataNo1=${cand.dataNo1} rowIdx=${cand.rowIdx}`);
    await aLoc.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const spanLoc = aLoc.locator('span.apt_mark').first();
    let clicked = false;
    for (const [target, label, opts] of [
        [spanLoc, 'span', {}],
        [aLoc,    'a',    {}],
        [aLoc,    'a-force', { force: true }],
    ]) {
        try { await target.click({ timeout: 3000, ...opts }); clicked = true; log(`  셀 클릭 OK via ${label}`); break; }
        catch (e) { log(`  셀 클릭 실패 (${label}): ${e.message.split('\n')[0]}`); }
    }
    if (!clicked) {
        await aLoc.evaluate(el => el.click());
        log('  셀 클릭 OK via element.click()');
    }

    // (2) 박수 선택 팝업 — 1박2일 기본 선택. "확인" 버튼 클릭
    await page.waitForTimeout(800);
    const popupClick = await page.evaluate(() => {
        // popup_layer 안의 submitBtn 또는 "확인" 텍스트 버튼
        const candidates = [
            ...document.querySelectorAll('a.submitBtn, button.submitBtn'),
            ...[...document.querySelectorAll('a, button')].filter(b => /확인|예약|선택/.test((b.innerText || '').trim())),
        ];
        for (const b of candidates) {
            if (b.offsetParent === null) continue;
            b.click();
            return { ok: true, text: (b.innerText || '').trim() };
        }
        return { ok: false };
    });
    log(`  박수 팝업 확인: ${JSON.stringify(popupClick)}`);

    // (3) 예약 폼 페이지 진입 대기 — #atmtcRsrvtPrvntChrct 또는 #chkAgree
    await page.waitForSelector('#atmtcRsrvtPrvntChrct, #chkAgree', { timeout: 15000 });
    log('  예약 폼 진입 확인');

    // (4~6) CAPTCHA OCR + 약관 + 예약신청 + 결제대기내역 도달 — 최대 8회 retry
    const dialogState = page._dialogState || { last: null };
    let reachedPending = false;
    let captchaTries = 0;
    const MAX_ATTEMPTS = 8;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        captchaTries = attempt;
        log(`  [Attempt ${attempt}/${MAX_ATTEMPTS}] CAPTCHA + 제출`);
        let captchaValue = null;
        for (let i = 1; i <= 4; i++) {
            captchaValue = await solveCaptcha(page, `${attempt}-${i}`);
            if (captchaValue) break;
            log(`    OCR 형식 실패 → 새로고침`);
            await refreshCaptcha(page);
        }
        if (!captchaValue) { await refreshCaptcha(page); continue; }
        await page.fill('#atmtcRsrvtPrvntChrct', captchaValue);
        await page.check('#chkAgree').catch(async () => { await page.click('label[for="chkAgree"]').catch(() => {}); });

        dialogState.last = null;
        await page.locator('#btnRsrvtSave').click({ timeout: 5000 });
        await page.waitForTimeout(800);   // confirm + 서버 응답 alert 받을 시간 확보

        reachedPending = await page.waitForFunction(() => {
            const h2 = document.querySelector('h2.container_title');
            const title = (h2?.innerText || '').trim();
            const url = location.href;
            if (title === '예약완료'   && /selectRsrvtCmpleView/.test(url)) return true;
            if (title === '결제대기내역' && /selectSttlmWtng/.test(url))      return true;
            return false;
        }, { timeout: 8000 }).then(() => true).catch(() => false);

        if (reachedPending) { log(`    OK 결제대기내역 도달 (시도 ${attempt})`); break; }

        const dlg = dialogState.last || '';
        if (/방지숫자|일치하지\s*않|보안문자|확인.*다시/.test(dlg)) {
            log(`    CAPTCHA 오답 → 사이트 자동 새로고침 대기`);
            await page.waitForTimeout(800);
            continue;
        }
        if (dlg && /약관|동의/.test(dlg)) { continue; }
        if (dlg && /하시겠습니까/.test(dlg)) { await page.waitForTimeout(500); continue; }
        if (dlg) throw new Error(`예약 실패 dialog: ${dlg}`);
        await page.waitForTimeout(800);
    }

    if (!reachedPending) throw new Error(`결제대기내역 미도달 (${MAX_ATTEMPTS}회 재시도 후)`);

    // 최종 검증 — false positive 차단
    const verify = await page.evaluate(() => ({
        url: location.href,
        h2: (document.querySelector('h2.container_title')?.innerText || '').trim(),
    }));
    const okPage = (verify.h2 === '예약완료'   && /selectRsrvtCmpleView/.test(verify.url))
                || (verify.h2 === '결제대기내역' && /selectSttlmWtng/.test(verify.url));
    if (!okPage) throw new Error(`false positive: h2="${verify.h2}" url=${verify.url.split('?')[0]}`);

    const info = await page.evaluate(() => {
        const box = document.querySelector('.stay_result_border');
        const findLi = (label) => {
            if (!box) return null;
            for (const li of box.querySelectorAll('li')) {
                const b = li.querySelector('b');
                if (b && b.innerText.trim() === label) return li.innerText.replace(b.innerText, '').trim();
            }
            return null;
        };
        const totalEl = box?.querySelector('.total .mn_num');
        const txt = document.body.innerText;
        const dlMatch = txt.match(/(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일\s*(\d{1,2})시\s*(\d{1,2})분/);
        return {
            roomInfo:    findLi('시설'),
            guests:      findLi('기준인원'),
            useDate:     findLi('이용일'),
            totalAmount: totalEl ? totalEl.innerText.trim() : null,
            payDeadline: dlMatch
                ? `${dlMatch[1]}-${dlMatch[2].padStart(2,'0')}-${dlMatch[3].padStart(2,'0')} ${dlMatch[4].padStart(2,'0')}:${dlMatch[5].padStart(2,'0')}`
                : null,
        };
    });

    const shotPath = path.join(SHOTS_DIR, 'reserved',
        `${fmtFileTs()}_${cand.ymd}_${cand.room.building}${cand.room.roomNo}호.png`);
    await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
    log(`${tag} ✅ 예약 성공 — ${info.roomInfo || ''}`);
    log(`  이용=${withDow(info.useDate) || ''} 인원=${info.guests || ''} 만기=${info.payDeadline || ''} 금액=${info.totalAmount || ''}`);
    log(`  캡차: ${captchaTries}회 시도 만에 통과`);

    return { ok: true, info: { ...info, captchaTries }, shotPath };
}

// ─── 메인 ─────────────────────────────────────────────────────
async function main() {
    if (!USER_ID || !USER_PW) throw new Error('.env에 USER_ID / USER_PW 필요');

    // 타겟 월 결정
    const now = new Date();
    let year, month;
    if (TARGET_MONTH) {
        [year, month] = TARGET_MONTH.split('-').map(Number);
    } else {
        // 다음 달 (10일 14:00 오픈은 일반적으로 익월 슬롯에 적용된다고 가정 — 실전 검증 필요)
        const nm = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        year = nm.getFullYear(); month = nm.getMonth() + 1;
    }

    // 정각 오픈 시각 (기본 14:00, 환경변수 OPEN_HOUR/OPEN_MIN으로 오버라이드 — 폴링 검증용)
    const openH = parseInt(process.env.OPEN_HOUR || '14', 10);
    const openM = parseInt(process.env.OPEN_MIN  || '0',  10);
    const openLocal = new Date();
    openLocal.setHours(openH, openM, 0, 0);
    const openMs = openLocal.getTime();

    log(`==== Forest 자동예약 시작. 타겟 ${year}-${month}, 오픈 ${openLocal.toLocaleString('ko-KR')} ====`);

    // 어제 00:00(KST) 이전 스크린샷 자동 정리
    const purged = purgeOldScreenshots();
    if (purged > 0) log(`🧹 오래된 스크린샷 ${purged}개 정리 (당일+어제만 유지)`);

    // 시간 동기화
    const offset = await syncServerOffset();

    // 공휴일 (대상 달 + 다음 달) — 월말 일요일 공휴일의 대체공휴일 판정용
    const hCurr = await fetchHolidays(year, month);
    let nextY = year, nextM = month + 1;
    if (nextM > 12) { nextM = 1; nextY++; }
    const hNext = await fetchHolidays(nextY, nextM);
    const holidays = new Set([...hCurr, ...hNext]);
    const dateCandidates = buildDateCandidates(year, month, holidays, PRESETS.suraksan.regularClosed);
    log(`후보 날짜 ${dateCandidates.length}개: ${dateCandidates.map(c => `${c.ymd}(${c.dayKind})`).join(', ')}`);

    // 상태 로드
    const state = loadState();
    const monthKey = `${year}-${String(month).padStart(2,'0')}`;
    const already = (state.reservations || []).filter(r => r.ymd.startsWith(monthKey));
    const alreadyYmds = already.map(r => r.ymd);
    log(`이번 달 이미 잡힌 건: ${already.length}건, 날짜=${alreadyYmds.join(',') || '(없음)'}`);

    if (already.length >= RULES.MONTHLY_CAP) {
        log(`월간 캡(${RULES.MONTHLY_CAP}) 도달 — 실행 종료`);
        return;
    }

    // 브라우저 (Hunt 트랙과 동일 — persistent context + stealth로 자동화 감지 회피)
    const userDataDir = path.join(__dirname, '.edge-profile');
    // 이전 비정상 종료로 남은 lock 파일 정리
    ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach(f => {
        try { fs.unlinkSync(path.join(userDataDir, f)); } catch {}
    });
    const ctx = await chromium.launchPersistentContext(userDataDir, {
        channel: 'msedge',
        headless: HEADLESS,
        viewport: null,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
        locale: 'ko-KR',
        timezoneId: 'Asia/Seoul',
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
            '--disable-blink-features=AutomationControlled',
            '--start-fullscreen',
            '--window-position=0,0',
        ],
    });
    await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages',  { get: () => ['ko-KR','ko','en-US','en'] });
        Object.defineProperty(navigator, 'plugins',    { get: () => [1,2,3,4,5] });
        window.chrome = window.chrome || { runtime: {} };
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    const browser = ctx.browser();

    const dialogState = { last: null };
    page.on('dialog', async d => {
        const m = d.message();
        log(`dialog: ${m}`);
        // confirm 류("~하시겠습니까")는 last에 저장 안 함 — alert(에러)만 추적
        if (!/하시겠습니까/.test(m)) dialogState.last = m;
        try { await d.accept(); } catch {}
    });
    // tryReserve가 dialogState를 참조할 수 있도록 page에 부착
    page._dialogState = dialogState;

    try {
        await login(page);
        await openMonthlyStatus(page, year, month);

        // 14:00 직전까지 대기
        await waitUntilOpen(offset, openMs);
        log('▶ 14:00 도달 — 예약 페이지 새로고침 후 후보 수집');

        // 정각에 풀린 슬롯 반영 — page.reload()만 하면 default 5월로 돌아가므로 필터 다시 적용
        await openMonthlyStatus(page, year, month);

        // 명시적 셀 등장 대기 — waitCalendarStable이 통과해도 querySelector 매칭이 약간 늦을 수 있음
        await page.waitForSelector('div.list_left a[href="#dtlView"][title]', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(500);

        let calendar = await collectCalendar(page, year, month);
        if (calendar.length === 0) {
            // 진단 + 재시도. 셀 상태 분포까지 출력해 매진(완)/미오픈/타이밍 분리
            const diag = await page.evaluate(() => {
                const counts = {};
                document.querySelectorAll('#dayListTbody span.apt_mark').forEach(s => {
                    const t = (s.innerText || '').trim() || '(빈값)';
                    counts[t] = (counts[t] || 0) + 1;
                });
                return {
                    labels: document.querySelectorAll('div.list_left a[href="#dtlView"][title]').length,
                    rows:   document.querySelectorAll('#dayListTbody > tr').length,
                    cells:  document.querySelectorAll('a.rsrvtSelectBtn[data-no-1]').length,
                    aplMarkTotal: document.querySelectorAll('#dayListTbody span.apt_mark').length,
                    statusCounts: counts,
                    url:    location.href,
                };
            });
            log(`  ⚠ 캘린더 0행 — labels=${diag.labels} rows=${diag.rows} 가용셀=${diag.cells} 전체apt_mark=${diag.aplMarkTotal}`);
            log(`  상태분포: ${JSON.stringify(diag.statusCounts)}`);
            log('  1.5초 대기 후 재수집 시도');
            await page.waitForTimeout(1500);
            calendar = await collectCalendar(page, year, month);
        }
        log(`캘린더 ${calendar.length} 행 수집`);

        let candidates = buildCandidates(calendar, dateCandidates);
        // 점수 (로그·진단용 — 실제 정렬은 다중키로 수행)
        candidates.forEach(c => {
            c.score = scoreCandidate({ rank: c.room.rank, dayKind: c.dayKind }) + (c.statusBonus || 0);
        });
        // Fast Fallback 정렬: dayKind > ymd(같은 날 내 rank 1→4 순차 시도) > rank > status
        //   같은 날짜에서 rank 1 실패하면 즉시 rank 2/3/4를 같은 날짜로 시도해 "객실은 양보, 날짜는 사수"
        candidates.sort((a, b) => {
            const ap = DAY_PRIORITY[a.dayKind] ?? -1000;
            const bp = DAY_PRIORITY[b.dayKind] ?? -1000;
            if (ap !== bp) return bp - ap;
            if (a.ymd !== b.ymd) return a.ymd.localeCompare(b.ymd);
            if (a.room.rank !== b.room.rank) return a.room.rank - b.room.rank;
            return (b.statusBonus || 0) - (a.statusBonus || 0);
        });
        log(`후보 ${candidates.length}개 (Fast Fallback: 날짜별 rank 1→4 순차). 상위 10:`);
        candidates.slice(0, 10).forEach(c =>
            log(`  ${c.score} : ${c.ymd}(${c.dayKind}) rank${c.room.rank} ${c.room.building} ${c.room.roomNo}호 ${c.room.name} [${c.status}]`)
        );

        // 우선순위 잡기 — 캡 없음, 연속 날짜만 차단 (1박2일 체크아웃 충돌 방지)
        //   같은 날짜(diff=0) 중복 스킵은 자명하므로 침묵, ±1일 인접 스킵만 로그
        let booked = [...already];
        const usedYmds = [...alreadyYmds];
        for (const c of candidates) {
            if (booked.length >= RULES.MONTHLY_CAP) break;
            if (RULES.NO_CONSECUTIVE_DAYS && isConsecutive(c.ymd, usedYmds)) {
                if (!usedYmds.includes(c.ymd)) {
                    log(`  스킵(인접일): ${c.ymd} ${c.room.building}${c.room.roomNo}호 — ±1일 ${usedYmds.join(',')} 잡혀있음`);
                }
                continue;
            }
            try {
                const r = await tryReserve(page, c);
                if (r.ok) {
                    const rec = {
                        ymd: c.ymd, building: c.room.building, roomNo: c.room.roomNo,
                        name: c.room.name, weekKey: c.weekKey, dryRun: !!r.dryRun, ts: Date.now(),
                        roomInfo:    r.info?.roomInfo    || null,
                        useDate:     r.info?.useDate     || null,
                        guests:      r.info?.guests      || null,
                        payDeadline: r.info?.payDeadline || null,
                        totalAmount: r.info?.totalAmount || null,
                    };
                    booked.push(rec);
                    usedYmds.push(c.ymd);
                    state.reservations = (state.reservations || []).concat(rec);
                    saveState(state);
                    const dowKor = ['일','월','화','수','목','금','토'][new Date(c.ymd + 'T00:00:00+09:00').getDay()];
                    const dateLabel = `${c.ymd}(${dowKor})`;
                    const msg = r.dryRun
                        ? `🧪 [DRY] 시뮬레이션: ${c.room.building} ${c.room.roomNo}호 ${c.room.name} / ${dateLabel}`
                        : `✅ 예약 성공 — ${rec.roomInfo || `${c.room.building} ${c.room.roomNo}호 ${c.room.name}`}\n` +
                          `   이용: ${withDow(rec.useDate) || dateLabel + ' (1박2일)'}\n` +
                          `   기준인원: ${rec.guests || '-'}\n` +
                          `   결제만기: ${rec.payDeadline || '(미파싱)'}\n` +
                          `   금액: ${rec.totalAmount || '(미파싱)'}\n` +
                          `   캡차 시도: ${r.info?.captchaTries || '?'}회`;
                    await notify(msg);
                }
            } catch (e) {
                log(`  실패: ${e.message}`);
                await page.screenshot({ path: path.join(SHOTS_DIR, 'errors', `${fmtFileTs()}_err.png`), fullPage: true }).catch(() => {});
            }
            // 다음 후보를 위해 월별현황 페이지로 복귀 + 같은 필터 다시 적용
            try {
                await openMonthlyStatus(page, year, month);
                const fresh = await collectCalendar(page, year, month);
                // calendar 갱신 (취소분/이미 잡힌 슬롯 반영)
                calendar.length = 0;
                for (const c of fresh) calendar.push(c);
            } catch (e) {
                log(`  ! 월별현황 복귀 실패: ${e.message}`);
            }
        }

        log(`==== 종료. 이번 실행 누적 ${booked.length - already.length}건 신규 ====`);
        if (booked.length > already.length) {
            await notify(`📋 예약 결과 ${booked.length}건 (신규 ${booked.length - already.length}): ` +
                booked.map(b => `${b.ymd} ${b.building}${b.roomNo}호`).join(', '));
        }
    } catch (e) {
        log(`치명적 오류: ${e.message}`);
        // 알림은 정식 운영(DRY_RUN=false)에서만 — 검증/시뮬 모드 노이즈 차단
        if (!DRY_RUN) await notify(`⚠️ 치명적 오류: ${e.message}`);
        await page.screenshot({ path: path.join(SHOTS_DIR, 'errors', `${fmtFileTs()}_fatal.png`), fullPage: true }).catch(() => {});
        throw e;
    } finally {
        log('5초 후 브라우저 자동 종료...');
        await page.waitForTimeout(5000);
        await ctx.close().catch(() => {});
    }
}

main().catch(e => { console.error(e); process.exit(1); });
