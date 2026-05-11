// 자동 발견 + 예약 검증 스크립트
//   타겟: (공립)(여수시)봉황산자연휴양림 → 휴양관 201호
//   날짜: 토/공휴일/금 중 가용한 것 자동 발견 (점수 내림차순)
//   목적: README의 점수 로직(토>공휴일>금)을 실제로 적용해 end-to-end 예약 검증

require('dotenv').config({ path: __dirname + '/../.env' });
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');
const Tesseract = require('tesseract.js');
const { applyMonthlyFilter, PRESETS, waitCalendarStable, presetLabel } = require('../filters');
// PRESETS는 위에서 require됨 — 충돌 검사 시 PRESETS.suraksan.openCron 참조
const { DAY_PRIORITY } = require('../rooms');

const USER_ID = process.env.USER_ID;
const USER_PW = process.env.USER_PW;
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK || '';
const HUNT_MODE = (process.env.HUNT || '').toLowerCase() === 'true';
const HEADLESS = (process.env.HEADLESS || '').toLowerCase() === 'true';

// Discord 알림 — 운영 채널에 [🌲 Forest] 프리픽스로 발송
async function notify(text) {
    if (!DISCORD_WEBHOOK) return;
    try {
        const body = JSON.stringify({ content: `[🌲 Forest${HUNT_MODE ? '·Hunt' : ''}] ${text}` });
        await fetch(DISCORD_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    } catch (e) { /* ignore — 알림 실패가 본 흐름 막지 않게 */ }
}

const ROOT     = path.join(__dirname, '..');
const LOG_DIR  = path.join(ROOT, 'logs');
const SHOT_DIR = path.join(ROOT, 'screenshots', 'live-reserve');
const STATE_FILE = path.join(ROOT, 'state.json');
fs.mkdirSync(LOG_DIR,  { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

// ─── state.json (Hunt 트랙: 잡힌 슬롯 영속 — 중복 시도 자동 제외) ────────────
function loadState() {
    if (!fs.existsSync(STATE_FILE)) return { reservations: [], huntReservations: [] };
    try {
        const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
        s.reservations     = s.reservations     || [];
        s.huntReservations = s.huntReservations || [];
        return s;
    } catch { return { reservations: [], huntReservations: [] }; }
}
function saveState(s) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
function huntKey(presetName, dataNo, ymdNum) {
    return `${presetName}|${dataNo}|${ymdNum}`;
}

const KOR_DOW = ['일','월','화','수','목','금','토'];
let _lastDateStr = null;   // 마지막으로 출력한 날짜 부분. 변동 시에만 풀스탬프 출력.
function fmtTs(d = new Date()) {
    const z = (n) => String(n).padStart(2, '0');
    const kst = new Date(d.getTime() + 9 * 3600_000);
    const dateStr = `${z(kst.getUTCFullYear() % 100)}-${z(kst.getUTCMonth() + 1)}-${z(kst.getUTCDate())}(${KOR_DOW[kst.getUTCDay()]})`;
    const timeStr = `${z(kst.getUTCHours())}:${z(kst.getUTCMinutes())}:${z(kst.getUTCSeconds())}`;
    if (dateStr !== _lastDateStr) { _lastDateStr = dateStr; return `${dateStr} ${timeStr}`; }
    return timeStr;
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
        SHOT_DIR,
        path.join(ROOT, 'screenshots', 'reserved'),
        path.join(ROOT, 'screenshots', 'errors'),
        path.join(ROOT, 'screenshots', 'probe'),
    ];
    let purged = 0;
    for (const d of dirs) {
        if (!fs.existsSync(d)) continue;
        for (const f of fs.readdirSync(d)) {
            const fp = path.join(d, f);
            try {
                const st = fs.statSync(fp);
                if (st.isFile() && st.mtimeMs < yesterdayKstMidnight) {
                    fs.unlinkSync(fp);
                    purged++;
                }
            } catch {}
        }
    }
    return purged;
}
function log(msg) {
    const line = `[${fmtTs()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(path.join(LOG_DIR, 'live-reserve.log'), line + '\n');
}
async function shot(page, name) {
    const p = path.join(SHOT_DIR, `${fmtFileTs()}_${name}.png`);
    await page.screenshot({ path: p, fullPage: true }).catch(() => {});
    log(`shot: ${path.basename(p)}`);
}

async function solveCaptcha(page, attempt) {
    const buf = await page.locator('#captchaImg').first().screenshot();
    fs.writeFileSync(path.join(SHOT_DIR, `${fmtFileTs()}_captcha_a${attempt}.png`), buf);
    // 3개 PSM 모드 병렬 OCR (직렬 대비 ~3배 가속)
    const psmModes = [7, 8, 13];
    const results = await Promise.all(psmModes.map(async psm => {
        const { data } = await Tesseract.recognize(buf, 'eng', {
            langPath: ROOT, cachePath: ROOT,
            tessedit_char_whitelist: '0123456789',
            tessedit_pageseg_mode: String(psm),
            psm,
        });
        return { psm, raw: (data.text || '').replace(/\D/g, '') };
    }));
    log(`  CAPTCHA OCR(${attempt}): ${results.map(r => `psm${r.psm}="${r.raw}"`).join(' | ')}`);
    // 다수결: 동일 6자리가 2개 이상이면 그것 채택 (신뢰도 ↑)
    const counts = {};
    for (const r of results) if (r.raw.length === 6) counts[r.raw] = (counts[r.raw] || 0) + 1;
    const majority = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (majority && majority[1] >= 2) { log(`    → 다수결 채택: ${majority[0]}`); return majority[0]; }
    // fallback: 첫 6자리 결과
    const six = results.find(r => r.raw.length === 6);
    if (six) return six.raw;
    const longer = results.find(r => r.raw.length > 6);
    if (longer) return longer.raw.slice(0, 6);
    return null;
}

// 공공데이터포털 특일정보 API
async function fetchHolidays(year, month) {
    const key = process.env.HOLIDAY_API_KEY;
    if (!key) return new Set();
    const url = `https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo`
        + `?serviceKey=${key}&solYear=${year}&solMonth=${String(month).padStart(2,'0')}`;
    try {
        const xml = await new Promise((res, rej) => {
            https.get(url, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => res(d)); }).on('error', rej);
        });
        const set = new Set();
        const re = /<locdate>(\d{8})<\/locdate>[\s\S]*?<isHoliday>([YN])<\/isHoliday>/g;
        let m; while ((m = re.exec(xml))) if (m[2] === 'Y') set.add(m[1]);
        // 일요일 공휴일 → 다음 월요일 대체공휴일 자동 추가 (API가 안 주므로 보정)
        for (const ymd of [...set]) {
            const dt = new Date(`${ymd.slice(0,4)}-${ymd.slice(4,6)}-${ymd.slice(6,8)}T00:00:00Z`);
            if (dt.getUTCDay() === 0) {
                const next = new Date(dt.getTime() + 86400_000);
                const nextYmd = `${next.getUTCFullYear()}${String(next.getUTCMonth()+1).padStart(2,'0')}${String(next.getUTCDate()).padStart(2,'0')}`;
                set.add(nextYmd);
            }
        }
        return set;
    } catch { return new Set(); }
}

// 토(+300) > 공휴일+다음날휴일(+200) > 금(+100) > 공휴일+다음날영업일(+50)
//   regularClosed(date): 휴양림별 정기휴무 판정 함수 (있으면 후보에서 제외)
function buildDateCandidates(year, month, holidays, regularClosed) {
    const out = [];
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const ymdOf = (dt) => `${dt.getUTCFullYear()}${String(dt.getUTCMonth()+1).padStart(2,'0')}${String(dt.getUTCDate()).padStart(2,'0')}`;
    const isOff = (dt) => {
        const dw = dt.getUTCDay();
        return dw === 0 || dw === 6 || holidays.has(ymdOf(dt));
    };
    for (let d = 1; d <= last; d++) {
        const date = new Date(Date.UTC(year, month - 1, d));
        const ymdNum = ymdOf(date);
        const isHoliday = holidays.has(ymdNum);
        const yesterdayIsHoliday = holidays.has(ymdOf(new Date(date.getTime() - 86400_000)));
        if (regularClosed && regularClosed(date, { isHoliday, yesterdayIsHoliday })) continue;
        const dow = date.getUTCDay();
        const nextOff = isOff(new Date(date.getTime() + 86400_000));
        let dayKind = 'other';
        if (dow === 6) dayKind = 'saturday';
        else if (dow === 5 && !isHoliday) dayKind = 'friday';
        else if (isHoliday) {
            if (dow === 0 && !nextOff) continue;
            dayKind = nextOff ? 'holiday' : 'holidayLone';
        }
        if (dayKind === 'other') continue;
        out.push({ ymdNum, day: d, dayKind, score: DAY_PRIORITY[dayKind] });
    }
    return out.sort((a, b) => b.score - a.score);
}

async function refreshCaptcha(page) {
    // 1순위: 사이트 공식 새로고침 버튼 (img src + 백엔드 토큰 같이 갱신)
    try {
        const btn = page.locator('#clickRefreshBtn').first();
        if (await btn.count()) {
            await btn.click({ timeout: 2000 });
            await page.waitForTimeout(600);
            return;
        }
    } catch {}
    // fallback: src에 rand 파라미터만 추가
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

(async () => {
    if (!USER_ID || !USER_PW) throw new Error('.env에 USER_ID/USER_PW 필요');

    const userDataDir = path.join(ROOT, '.edge-profile');
    // 이전 비정상 종료로 남은 lock 파일 정리 (자동 launch 보장)
    ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach(f => {
        try { fs.unlinkSync(path.join(userDataDir, f)); } catch {}
    });
    const ctx = await chromium.launchPersistentContext(userDataDir, {
        channel: 'msedge',
        headless: HEADLESS,
        // headless: viewport 명시 / headful: null로 OS 창 크기 사용
        viewport: HEADLESS ? { width: 1920, height: 1200 } : null,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
        locale: 'ko-KR',
        timezoneId: 'Asia/Seoul',
        ignoreDefaultArgs: ['--enable-automation'],
        args: HEADLESS
            ? ['--disable-blink-features=AutomationControlled', '--window-size=1920,1200']
            : ['--disable-blink-features=AutomationControlled', '--start-fullscreen', '--window-position=0,0'],
    });
    await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages',  { get: () => ['ko-KR','ko','en-US','en'] });
        Object.defineProperty(navigator, 'plugins',    { get: () => [1,2,3,4,5] });
        window.chrome = window.chrome || { runtime: {} };
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    const dialogState = { last: null };
    page.on('dialog', async d => {
        const m = d.message();
        log(`dialog: ${m}`);
        // confirm 류("~하시겠습니까")는 정상 진행 묻는 거라 last에 저장 안 함. alert(에러)만 추적.
        if (!/하시겠습니까/.test(m)) dialogState.last = m;
        try { await d.accept(); } catch {}
    });

    // 객실 인실 타깃은 PRESETS의 targetCapacities로 휴양림별 동적 결정
    const TARGET_YEAR  = 2026;
    const TARGET_MONTH = 5;
    // 후보 요일 분류 — 토(+300) / 공휴일+다음날휴일(+300)만. 금/공휴일+다음날영업일은 제외
    const ELIGIBLE_KINDS = new Set(['saturday', 'holiday']);

    async function safeGoto(url, label) {
        const backoffs = [3000, 8000, 20000, 45000];
        for (let attempt = 0; attempt < backoffs.length + 1; attempt++) {
            try {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
                return true;
            } catch (e) {
                const wait = backoffs[attempt];
                log(`!! goto ${label} 시도 ${attempt + 1} 실패: ${e.message.split('\n')[0]}`);
                if (wait === undefined) {
                    log('!! 모든 재시도 실패. 가능 원인:');
                    log('   1) 사이트 측 IP 일시 차단 (반복 자동화 시도) — 5~30분 후 재시도');
                    log('   2) 네트워크/방화벽이 RST — VPN on/off 또는 다른 회선');
                    log('   3) .edge-profile 손상 — 폴더 삭제 후 재시도');
                    log('   4) 일반 Edge 브라우저로 직접 사이트 열어보기 → 정상이면 자동화 fingerprint 문제');
                    return false;
                }
                log(`   ${wait/1000}초 대기 후 재시도...`);
                await page.waitForTimeout(wait);
            }
        }
        return false;
    }

    // 한 휴양림에 대해 2인실/4인실 + saturday/holiday 슬롯을 1건 시도
    async function tryOnePreset(name, preset, holidays, progress, excludeKeys, state) {
        const prefix = progress ? `${progress.idx}/${progress.total} ` : '';
        log(`\n========== ${prefix}[${presetLabel(preset)}] ==========`);
        log(`  ${preset.notes}`);

        // 월별현황 진입 (매 휴양림마다 새로) — applyMonthlyFilter 안에서 안정화까지 처리하므로 추가 대기 불필요
        const ok = await safeGoto('https://www.foresttrip.go.kr/rep/or/sssn/monthRsrvtStatus.do?hmpgId=FRIP&menuId=001004', `month-status:${name}`);
        if (!ok) return { ok: false, reason: 'navigate-failed' };

        // 필터 (cascading) — applyMonthlyFilter가 내부에서 waitCalendarStable 호출
        try {
            await applyMonthlyFilter(page, { yearMonth: `${TARGET_YEAR}${String(TARGET_MONTH).padStart(2,'0')}`, ...preset });
        } catch (e) {
            log(`  ! 필터 실패: ${e.message.split('\n')[0]}`);
            return { ok: false, reason: 'filter-failed', error: e.message };
        }

        // 후보 산출
        const dateCands = buildDateCandidates(TARGET_YEAR, TARGET_MONTH, holidays, preset.regularClosed);

        // 휴양림별 targetCapacities로 동적 패턴 생성 (예: ['2인','4인'] → /\(2인\// , /\(4인\//)
        const targetCaps = preset.targetCapacities || ['2인', '4인'];   // fallback
        const patterns = targetCaps.map(c => `\\(${c}/`);
        const priorityPattern = patterns[0];   // 첫 번째가 우선 (+20)

        // 객실 × 후보 매칭 (preset.targetCapacities + saturday/holiday). 첫 번째 인실 +20점 우선.
        const { rooms, tryList } = await page.evaluate(({ patterns, priorityPattern, dateCands, eligibleKinds }) => {
            const leftRoot = document.querySelector('div.list_left') || document;
            const labelEls = [...leftRoot.querySelectorAll('a[href="#dtlView"][title]')];
            const titles = labelEls.map(a => a.closest('li')).filter(Boolean)
                .map(li => li.querySelector('a[href="#dtlView"][title]').getAttribute('title') || '');
            const rightRows = [...document.querySelectorAll('#dayListTbody > tr')];
            const rooms = [];
            const tryList = [];
            const kindSet = new Set(eligibleKinds);
            const priRe = priorityPattern ? new RegExp(priorityPattern) : null;
            for (let i = 0; i < Math.min(titles.length, rightRows.length); i++) {
                const title = titles[i];
                if (!patterns.some(p => new RegExp(p).test(title))) continue;
                rooms.push({ idx: i, title });
                const capBonus = (priRe && priRe.test(title)) ? 20 : 0;
                const tr = rightRows[i];
                for (const dc of dateCands) {
                    if (!kindSet.has(dc.dayKind)) continue;
                    const a = tr.querySelector(`a.rsrvtSelectBtn[data-no-1="${dc.ymdNum}"]`);
                    if (!a) continue;
                    const status = (a.querySelector('span')?.innerText || '').trim();
                    if (status !== '예' && status !== '대') continue;
                    tryList.push({
                        roomTitle: title, roomIdx: i,
                        ymdNum: dc.ymdNum, dayKind: dc.dayKind, status,
                        dataNo: a.getAttribute('data-no'),
                        finalScore: dc.score + capBonus + (status === '예' ? 5 : 0),
                    });
                }
            }
            tryList.sort((a, b) => b.finalScore - a.finalScore);
            return { rooms, tryList };
        }, { patterns, priorityPattern, dateCands, eligibleKinds: [...ELIGIBLE_KINDS] });

        const capCounts = targetCaps.map(c => `${c} ${rooms.filter(r => new RegExp(`\\(${c}/`).test(r.title)).length}`).join(', ');
        log(`  매칭 객실 ${rooms.length}개 (대상: ${targetCaps.join('+')}; ${capCounts}) / 가용 슬롯 ${tryList.length}건`);
        if (tryList.length === 0) return { ok: false, reason: 'no-slot', roomCount: rooms.length };

        // state.json의 huntReservations 기준으로 이미 잡은 슬롯 자동 제외 (중복 시도 절감)
        const beforeFilter = tryList.length;
        const filtered = tryList.filter(t => !excludeKeys.has(huntKey(name, t.dataNo, t.ymdNum)));
        const skippedDup = beforeFilter - filtered.length;
        if (skippedDup > 0) log(`  ⏭ 이미 잡은 슬롯 ${skippedDup}건 제외 → 시도 가능 ${filtered.length}건`);
        if (filtered.length === 0) return { ok: false, reason: 'all-already-reserved', skippedDup };
        tryList.length = 0; tryList.push(...filtered);
        log(`  상위 5: ${tryList.slice(0, 5).map(x => `${x.ymdNum}(${x.dayKind}/${x.status}) ${x.roomTitle}`).join(' / ')}`);

        const target = tryList[0];
        log(`  ▶ 시도: ${target.roomTitle} / ${target.ymdNum}(${target.dayKind}/${target.status})`);

        // 셀 클릭 (4단계 fallback)
        const aLoc = page.locator(`a.rsrvtSelectBtn[data-no="${target.dataNo}"][data-no-1="${target.ymdNum}"]`).first();
        if (!(await aLoc.count())) return { ok: false, reason: 'cell-not-found' };
        await aLoc.scrollIntoViewIfNeeded();
        const spanLoc = aLoc.locator('span.apt_mark').first();
        let clicked = false;
        for (const [t, lbl, opts] of [[spanLoc, 'span', {}], [aLoc, 'a', {}], [aLoc, 'a-force', { force: true }]]) {
            try { await t.click({ timeout: 3000, ...opts }); clicked = true; break; } catch {}
        }
        if (!clicked) await aLoc.evaluate(el => el.click());

        // 박수 팝업 → "확인" 클릭. 박수 팝업이 ajax로 뜨므로 명시적 대기.
        await page.waitForSelector('a.submitBtn, button.submitBtn', { timeout: 5000 }).catch(() => {});
        await page.evaluate(() => {
            const list = [
                ...document.querySelectorAll('a.submitBtn, button.submitBtn'),
                ...[...document.querySelectorAll('a, button')].filter(b => /확인|예약|선택/.test((b.innerText || '').trim())),
            ];
            for (const b of list) { if (b.offsetParent !== null) { b.click(); return; } }
        });

        // 예약 폼 진입 대기 — selector 도착하면 즉시 진행 (불필요한 추가 대기 제거)
        try {
            await page.waitForSelector('#atmtcRsrvtPrvntChrct', { timeout: 12000 });
        } catch (e) {
            log(`  ! 예약 폼 미진입: ${e.message.split('\n')[0]}`);
            return { ok: false, reason: 'form-not-loaded' };
        }

        // CAPTCHA + 제출 루프 (최대 8회)
        let reached = false;
        let captchaTries = 0;
        const MAX_ATTEMPTS = 8;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            captchaTries = attempt;
            let captcha = null;
            for (let i = 1; i <= 4; i++) {
                captcha = await solveCaptcha(page, `${attempt}-${i}`);
                if (captcha) break;
                await refreshCaptcha(page);
            }
            if (!captcha) { await refreshCaptcha(page); continue; }
            await page.fill('#atmtcRsrvtPrvntChrct', captcha);
            await page.check('#chkAgree').catch(async () => { await page.click('label[for="chkAgree"]').catch(() => {}); });

            dialogState.last = null;
            await page.locator('#btnRsrvtSave').click({ timeout: 5000 });
            await page.waitForTimeout(500);   // confirm + 서버 응답 alert 동시 처리

            reached = await page.waitForFunction(() => {
                const h2 = document.querySelector('h2.container_title');
                const title = (h2?.innerText || '').trim();
                const url = location.href;
                // h2 + URL 둘 다 일치해야 진짜 성공 (false positive 방지)
                if (title === '예약완료'   && /selectRsrvtCmpleView/.test(url)) return true;
                if (title === '결제대기내역' && /selectSttlmWtng/.test(url))      return true;
                return false;
            }, { timeout: 8000 }).then(() => true).catch(() => false);

            if (reached) {
                const detail = await page.evaluate(() => ({
                    url: location.href,
                    h2: (document.querySelector('h2.container_title')?.innerText || '').trim(),
                }));
                log(`    ✓ reached: title="${detail.h2}" url=${detail.url.split('?')[0]}`);
                break;
            }

            const dlg = dialogState.last || '';
            if (/방지숫자|일치하지\s*않|보안문자|확인.*다시/.test(dlg)) { await page.waitForTimeout(800); continue; }
            if (dlg && /약관|동의/.test(dlg)) continue;
            if (dlg && /하시겠습니까/.test(dlg)) { await page.waitForTimeout(500); continue; }
            if (dlg) return { ok: false, reason: 'dialog-error', error: dlg };
            await page.waitForTimeout(800);
        }

        if (!reached) {
            await shot(page, `${name}_failed`);
            return { ok: false, reason: 'submit-failed', captchaTries };
        }

        await page.waitForTimeout(500);   // 페이지 안정화

        // 최종 검증 — 페이지 URL + h2 둘 다 한 번 더 확인 (false positive 차단)
        const verify = await page.evaluate(() => ({
            url: location.href,
            h2: (document.querySelector('h2.container_title')?.innerText || '').trim(),
        }));
        const okPage = (verify.h2 === '예약완료'   && /selectRsrvtCmpleView/.test(verify.url))
                    || (verify.h2 === '결제대기내역' && /selectSttlmWtng/.test(verify.url));
        if (!okPage) {
            log(`  ✗ 최종 검증 실패: h2="${verify.h2}" url=${verify.url.split('?')[0]}`);
            await shot(page, `${name}_falsepositive`);
            return { ok: false, reason: 'false-positive', detail: verify };
        }
        await shot(page, `${name}_success`);

        // 정보 파싱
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

        log(`  ✅ ${info.roomInfo} / ${withDow(info.useDate)} / ${info.totalAmount} (캡차 ${captchaTries}회)`);

        // state.json에 잡은 슬롯 기록 (다음 사이클 중복 시도 자동 제외)
        if (state) {
            state.huntReservations.push({
                ts: Date.now(),
                presetName: name,
                ymdNum: target.ymdNum,
                dataNo: target.dataNo,
                roomInfo:    info.roomInfo,
                useDate:     info.useDate,
                totalAmount: info.totalAmount,
                payDeadline: info.payDeadline,
            });
            saveState(state);
            excludeKeys.add(huntKey(name, target.dataNo, target.ymdNum));
        }

        // 즉시 Discord 알림 (성공 직후)
        await notify(
            `✅ 예약 성공 — ${presetLabel(preset)}\n` +
            `   객실: ${info.roomInfo || '(파싱 실패)'}\n` +
            `   이용: ${withDow(info.useDate) || '(파싱 실패)'}\n` +
            `   인원: ${info.guests || '-'}\n` +
            `   금액: ${info.totalAmount || '(파싱 실패)'}\n` +
            `   결제만기: ${info.payDeadline || '(파싱 실패)'}\n` +
            `   캡차 시도: ${captchaTries}회`
        );

        return { ok: true, target, info, captchaTries };
    }

    const T0 = Date.now();   // 전체 소요 시간 측정 시작

    try {
        log(`========== 시작 ==========`);
        log(`🌲 ${HUNT_MODE ? 'Hunt' : 'live-reserve'} 모드 (${HEADLESS ? 'headless' : 'headful'}) — 실제 예약 진행 (.env의 DRY_RUN/TEST_MODE는 index.js 전용이라 영향 없음)`);

        // 어제 00:00(KST) 이전 스크린샷 자동 정리
        const purged = purgeOldScreenshots();
        if (purged > 0) log(`🧹 오래된 스크린샷 ${purged}개 정리 (당일+어제만 유지)`);

        // Monthly 트랙 발화 윈도우(매월 10일 13:50~14:30) 충돌 방지 — Hunt 양보
        // 같은 .edge-profile 공유라 동시 실행 시 lock 충돌 + 사이트 중복 접근 위험
        if (HUNT_MODE) {
            const monthlyCron = PRESETS.suraksan?.openCron;   // { kind: 'monthly', day: 10, hour: 14 }
            if (monthlyCron?.kind === 'monthly') {
                const now = new Date();
                if (now.getDate() === monthlyCron.day) {
                    const minsFromOpen = (now.getHours() - monthlyCron.hour) * 60 + now.getMinutes();
                    if (minsFromOpen >= -10 && minsFromOpen <= 30) {
                        log(`⏸ Monthly 트랙 발화 윈도우 (매월 ${monthlyCron.day}일 ${monthlyCron.hour}:00 ±10~30분) — Hunt 사이클 양보 후 즉시 종료`);
                        await ctx.close().catch(() => {});
                        return;
                    }
                }
            }
        }

        // 0. 메인 워밍업
        log('STEP 0: 메인 워밍업');
        const mainOk = await safeGoto('https://www.foresttrip.go.kr/main.do', 'main');
        if (!mainOk) throw new Error('메인 페이지 진입 실패 — 위 안내 참조');
        await page.waitForTimeout(500);

        // 1. 로그인
        log('STEP 1: 로그인');
        const loginOk = await safeGoto('https://www.foresttrip.go.kr/com/login.do?hmpgId=ID02030129&targetUrl=/indvz/main.do?hmpgId=ID02030129', 'login');
        if (!loginOk) throw new Error('로그인 페이지 진입 실패');
        const alreadyLoggedIn = await page.locator('a:has-text("로그아웃")').first().isVisible().catch(() => false);
        if (!alreadyLoggedIn) {
            await page.fill('#mmberId', USER_ID);
            await page.fill('#gnrlMmberPssrd', USER_PW);
            await Promise.all([
                page.waitForLoadState('domcontentloaded'),
                page.click('input.loginBtn[type="submit"]'),
            ]);
            await page.waitForTimeout(500);
        } else {
            log('  세션 유지됨 (재로그인 생략)');
        }
        await shot(page, '01_login');

        // 2. 공휴일 (현재달 + 다음달) 한 번만 fetch
        const hCurr = await fetchHolidays(TARGET_YEAR, TARGET_MONTH);
        let nextY = TARGET_YEAR, nextM = TARGET_MONTH + 1;
        if (nextM > 12) { nextM = 1; nextY++; }
        const hNext = await fetchHolidays(nextY, nextM);
        const holidays = new Set([...hCurr, ...hNext]);
        log(`공휴일 ${TARGET_YEAR}-${TARGET_MONTH}: ${[...hCurr].join(', ') || '(없음)'} / 다음달: ${[...hNext].join(', ') || '(없음)'}`);

        // 3. state.json 로드 + 기존 huntReservations로 excludeKeys 생성 (중복 시도 자동 제외)
        const state = loadState();
        const excludeKeys = new Set(state.huntReservations.map(r => huntKey(r.presetName, r.dataNo, r.ymdNum)));
        log(`기존 huntReservations: ${state.huntReservations.length}건 (excludeKeys ${excludeKeys.size}개)`);

        // 4. PRESETS 전체 순회 — 각 휴양림에서 2인실/4인실 + saturday/holiday 슬롯 1건씩
        const reserved = [];
        const skipped = [];
        const presetEntries = Object.entries(PRESETS);
        log(`\n🌲 휴양림 ${presetEntries.length}개 순회 시작 — 2/4/5인실 + 토/공휴일(다음날휴일)`);

        for (let i = 0; i < presetEntries.length; i++) {
            const [name, preset] = presetEntries[i];
            const progress = { idx: i + 1, total: presetEntries.length };
            try {
                const result = await tryOnePreset(name, preset, holidays, progress, excludeKeys, state);
                if (result.ok) reserved.push({ name, preset, ...result });
                else           skipped.push({ name, preset, ...result });
            } catch (e) {
                log(`  ❌ [${presetLabel(preset)}] 처리 중 예외: ${e.message.split('\n')[0]}`);
                skipped.push({ name, preset, ok: false, reason: 'exception', error: e.message });
                await shot(page, `${name}_exception`).catch(() => {});
            }
            await page.waitForTimeout(800);   // 다음 휴양림 전 짧은 쿨다운
        }

        // 4. 최종 요약
        const elapsedMs = Date.now() - T0;
        const elapsedMin = Math.floor(elapsedMs / 60000);
        const elapsedSec = Math.round((elapsedMs % 60000) / 1000);
        log(`\n========== 최종 ==========`);
        log(`⏱ 총 소요: ${elapsedMin}분 ${elapsedSec}초`);
        log(`예약 성공 ${reserved.length}건 / 스킵·실패 ${skipped.length}건`);
        if (reserved.length) {
            log(`✅ 성공:`);
            reserved.forEach(r => log(`  [${presetLabel(r.preset)}] ${r.info.roomInfo} / ${withDow(r.info.useDate)} / ${r.info.totalAmount} (캡차 ${r.captchaTries}회, 만기 ${r.info.payDeadline})`));
        }
        if (skipped.length) {
            log(`⏭ 스킵·실패:`);
            skipped.forEach(s => {
                const detail = s.error ? ` — ${s.error.split('\n')[0]}` : (s.roomCount !== undefined ? ` (객실 ${s.roomCount}개)` : '');
                log(`  [${presetLabel(s.preset)}] ${s.reason}${detail}`);
            });
        }
        fs.writeFileSync(path.join(LOG_DIR, 'live-reserve-batch-result.json'),
            JSON.stringify({
                reserved: reserved.map(r => ({ name: r.name, ...r.info, captchaTries: r.captchaTries })),
                skipped:  skipped.map(s => ({ name: s.name, reason: s.reason, error: s.error })),
            }, null, 2));

        // Hunt 사이클 종료 알림 — 신규 예약이 있을 때만 (스팸 방지)
        if (reserved.length > 0) {
            const lines = reserved.map(r =>
                `  ✓ ${presetLabel(r.preset)}: ${r.info.roomInfo} / ${withDow(r.info.useDate)} / ${r.info.totalAmount}`);
            await notify(
                `📋 Hunt 사이클 종료 — ${elapsedMin}분 ${elapsedSec}초\n` +
                `예약 ${reserved.length}건 / 스킵 ${skipped.length}건\n` +
                lines.join('\n')
            );
        }

    } catch (e) {
        log(`!! 오류: ${e.message}`);
        await shot(page, 'fatal');
    } finally {
        // 양보·예외로 ctx 이미 닫혀있으면 5초 대기·재닫기 모두 스킵
        if (!page.isClosed()) {
            log('5초 후 브라우저 자동 종료...');
            try { await page.waitForTimeout(5000); } catch {}
            await ctx.close().catch(() => {});
        }
        // 사이클 구분용 빈 줄 — 다음 사이클 banner와 시각적 분리
        console.log('');
        fs.appendFileSync(path.join(LOG_DIR, 'live-reserve.log'), '\n');
    }
})();
