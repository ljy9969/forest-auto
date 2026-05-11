// 활성 휴양림 4개의 객실 라벨만 빠르게 dump
//   suraksan / sinsido / muuido / songivalley
//   예약 시도 없음. 로그인 + 월별현황 + 필터 + 객실 라벨 추출 → 콘솔 + logs/rooms-dump.json

require('dotenv').config({ path: __dirname + '/../.env' });
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { applyMonthlyFilter, PRESETS, presetLabel } = require('../filters');

const USER_ID = process.env.USER_ID;
const USER_PW = process.env.USER_PW;
const ROOT    = path.join(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const KOR_DOW = ['일','월','화','수','목','금','토'];
let _last = null;
function fmtTs() {
    const z = (n) => String(n).padStart(2, '0');
    const k = new Date(Date.now() + 9 * 3600_000);
    const d = `${z(k.getUTCFullYear() % 100)}-${z(k.getUTCMonth()+1)}-${z(k.getUTCDate())}(${KOR_DOW[k.getUTCDay()]})`;
    const t = `${z(k.getUTCHours())}:${z(k.getUTCMinutes())}:${z(k.getUTCSeconds())}`;
    if (d !== _last) { _last = d; return `${d} ${t}`; }
    return t;
}
function log(msg) {
    const line = `[${fmtTs()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(path.join(LOG_DIR, 'dump-rooms.log'), line + '\n');
}

(async () => {
    if (!USER_ID || !USER_PW) throw new Error('.env에 USER_ID/USER_PW 필요');

    const userDataDir = path.join(ROOT, '.edge-profile');
    const ctx = await chromium.launchPersistentContext(userDataDir, {
        channel: 'msedge',
        headless: false,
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
        window.chrome = window.chrome || { runtime: {} };
    });
    const page = ctx.pages()[0] || await ctx.newPage();
    page.on('dialog', async d => { try { await d.accept(); } catch {} });

    const T0 = Date.now();
    const result = {};

    try {
        log('STEP 0: 메인 워밍업');
        await page.goto('https://www.foresttrip.go.kr/main.do', { waitUntil: 'domcontentloaded', timeout: 30000 });

        log('STEP 1: 로그인');
        await page.goto('https://www.foresttrip.go.kr/com/login.do?hmpgId=ID02030129&targetUrl=/indvz/main.do?hmpgId=ID02030129',
            { waitUntil: 'domcontentloaded', timeout: 30000 });
        const loggedIn = await page.locator('a:has-text("로그아웃")').first().isVisible().catch(() => false);
        if (!loggedIn) {
            await page.fill('#mmberId', USER_ID);
            await page.fill('#gnrlMmberPssrd', USER_PW);
            await Promise.all([page.waitForLoadState('domcontentloaded'), page.click('input.loginBtn[type="submit"]')]);
            await page.waitForTimeout(500);
        } else {
            log('  세션 유지됨 (재로그인 생략)');
        }

        const presetEntries = Object.entries(PRESETS);
        log(`STEP 2: 활성 휴양림 ${presetEntries.length}개 객실 dump 시작`);

        for (let i = 0; i < presetEntries.length; i++) {
            const [name, preset] = presetEntries[i];
            log(`\n========== ${i + 1}/${presetEntries.length} [${presetLabel(preset)}] ==========`);
            try {
                await page.goto('https://www.foresttrip.go.kr/rep/or/sssn/monthRsrvtStatus.do?hmpgId=FRIP&menuId=001004',
                    { waitUntil: 'domcontentloaded', timeout: 30000 });
                await applyMonthlyFilter(page, { yearMonth: '202605', ...preset });

                const rooms = await page.evaluate(() => {
                    const out = [];
                    document.querySelectorAll('div.list_left a[href="#dtlView"][title]').forEach(a => {
                        out.push(a.getAttribute('title'));
                    });
                    return out;
                });

                // 인실 분류
                const buckets = {};
                rooms.forEach(t => {
                    const m = t.match(/\((\d+)인/);
                    const cap = m ? `${m[1]}인` : '기타';
                    (buckets[cap] = buckets[cap] || []).push(t);
                });

                result[name] = {
                    label: presetLabel(preset),
                    total: rooms.length,
                    bucketCounts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
                    rooms,
                };

                log(`  총 ${rooms.length}개`);
                Object.entries(buckets).sort((a, b) => parseInt(a[0]) - parseInt(b[0])).forEach(([cap, list]) => {
                    log(`  ${cap}실 ${list.length}개:`);
                    list.forEach(t => log(`    - ${t}`));
                });
            } catch (e) {
                log(`  ! 실패: ${e.message.split('\n')[0]}`);
                result[name] = { label: presetLabel(preset), error: e.message };
            }
            await page.waitForTimeout(500);
        }

        const elapsed = Date.now() - T0;
        log(`\n⏱ 총 ${Math.floor(elapsed / 1000)}초 소요`);
        log(`결과 저장 → logs/rooms-dump.json`);
        fs.writeFileSync(path.join(LOG_DIR, 'rooms-dump.json'), JSON.stringify(result, null, 2));
    } catch (e) {
        log(`!! 치명적 오류: ${e.message}`);
    } finally {
        log('브라우저는 그대로 둡니다. 결과 확인 후 닫아주세요.');
    }
})();
