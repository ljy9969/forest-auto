// 라이브 구조 검증 스크립트
//   타겟: 광주/전남 → (공립)(여수시)봉황산자연휴양림 → [휴양관]휴양관 201호 (4인/39㎡) → 5월 16일(토)
// 목적:
//   1) 로그인 흐름 검증
//   2) 월별현황 페이지 필터 셀렉터 채집
//   3) 5월 16일 201호 셀(예약가능)을 클릭해 다음 단계로 넘어가는 흐름 캡처
//   4) NetFunnel handshake 트래픽 기록
// 안전:
//   - "예약신청" 최종 버튼 직전에 멈춤 (DRY_RUN 강제)
//   - 모든 네트워크 요청/응답을 logs/probe-net.jsonl에 기록
//   - 단계별 스크린샷을 screenshots/probe/에 저장
//   - 개발자 도구 감지 회피: webdriver 플래그 제거 + devtools 닫힌 상태로 운영

require('dotenv').config({ path: __dirname + '/../.env' });
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const USER_ID = process.env.USER_ID;
const USER_PW = process.env.USER_PW;

const ROOT     = path.join(__dirname, '..');
const LOG_DIR  = path.join(ROOT, 'logs');
const SHOT_DIR = path.join(ROOT, 'screenshots', 'probe');
fs.mkdirSync(LOG_DIR,  { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const NET_LOG = path.join(LOG_DIR, 'probe-net.jsonl');
fs.writeFileSync(NET_LOG, '');   // truncate

const KOR_DOW = ['일','월','화','수','목','금','토'];
function fmtTs(d = new Date()) {
    const z = (n) => String(n).padStart(2, '0');
    const kst = new Date(d.getTime() + 9 * 3600_000);
    return `${z(kst.getUTCFullYear() % 100)}-${z(kst.getUTCMonth() + 1)}-${z(kst.getUTCDate())}` +
           `(${KOR_DOW[kst.getUTCDay()]}) ${z(kst.getUTCHours())}:${z(kst.getUTCMinutes())}:${z(kst.getUTCSeconds())}`;
}
function log(msg) {
    const line = `[${fmtTs()}] ${msg}`;
    console.log(line);
    fs.appendFileSync(path.join(LOG_DIR, 'probe.log'), line + '\n');
}

async function shot(page, name) {
    const p = path.join(SHOT_DIR, `${Date.now()}_${name}.png`);
    await page.screenshot({ path: p, fullPage: true }).catch(() => {});
    log(`shot: ${path.basename(p)}`);
}

(async () => {
    if (!USER_ID || !USER_PW) throw new Error('.env에 USER_ID/USER_PW 필요');

    // persistent context 사용: 첫 실행 후 쿠키/캐시 유지로 사이트가 일반 사용자처럼 인식
    const userDataDir = path.join(ROOT, '.edge-profile');
    fs.mkdirSync(userDataDir, { recursive: true });

    const ctx = await chromium.launchPersistentContext(userDataDir, {
        channel: 'msedge',
        headless: false,
        devtools: false,
        viewport: { width: 1400, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
        locale: 'ko-KR',
        timezoneId: 'Asia/Seoul',
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
            '--disable-blink-features=AutomationControlled',
        ],
    });

    // navigator.webdriver 등 자동화 플래그 마스킹
    await ctx.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages',  { get: () => ['ko-KR', 'ko', 'en-US', 'en'] });
        Object.defineProperty(navigator, 'plugins',    { get: () => [1, 2, 3, 4, 5] });
        window.chrome = window.chrome || { runtime: {} };
    });

    const page = ctx.pages()[0] || await ctx.newPage();
    const browser = ctx.browser();

    // 네트워크 캡처 (NetFunnel + 예약 endpoint)
    page.on('request', req => {
        const url = req.url();
        if (/netfunnel|fcfsRsrvt|monthRsrvt|selectFcFs|sssn|rep\/or/i.test(url)) {
            fs.appendFileSync(NET_LOG, JSON.stringify({
                t: Date.now(), kind: 'req', method: req.method(), url,
                postData: req.postData() || null,
                headers: req.headers(),
            }) + '\n');
        }
    });
    page.on('response', async res => {
        const url = res.url();
        if (/netfunnel|fcfsRsrvt|monthRsrvt|selectFcFs|sssn|rep\/or/i.test(url)) {
            let body = null;
            try {
                const ct = res.headers()['content-type'] || '';
                if (/json|text|xml|html/.test(ct) && url.length < 500) {
                    body = await res.text();
                    if (body.length > 4000) body = body.slice(0, 4000) + '...[truncated]';
                }
            } catch {}
            fs.appendFileSync(NET_LOG, JSON.stringify({
                t: Date.now(), kind: 'res', status: res.status(), url, body,
            }) + '\n');
        }
    });

    page.on('dialog', async d => { log(`dialog: ${d.message()}`); try { await d.accept(); } catch {} });

    async function safeGoto(url, label) {
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
                return true;
            } catch (e) {
                log(`!! goto ${label} 시도 ${attempt} 실패: ${e.message}`);
                if (attempt < 3) await page.waitForTimeout(2000 * attempt);
            }
        }
        return false;
    }

    try {
        // ── Step 0: 메인 워밍업 (사이트 측 봇 방어 통과) ─────────
        log('STEP 0: 메인 페이지 워밍업');
        const mainOk = await safeGoto('https://www.foresttrip.go.kr/main.do', 'main');
        if (!mainOk) throw new Error('메인 페이지 진입 자체가 차단됨 (네트워크/방화벽 확인 필요)');
        await page.waitForTimeout(2000);
        await shot(page, '00_main_warmup');

        // ── Step 1: 로그인 ────────────────────────────────────────
        log('STEP 1: 로그인 페이지');
        const loginOk = await safeGoto(
            'https://www.foresttrip.go.kr/com/login.do?hmpgId=ID02030129&targetUrl=/indvz/main.do?hmpgId=ID02030129',
            'login');
        if (!loginOk) throw new Error('로그인 페이지 진입 실패 (재시도 3회 모두 실패)');
        await shot(page, '01_login_page');

        await page.fill('#mmberId', USER_ID);
        await page.fill('#gnrlMmberPssrd', USER_PW);
        await Promise.all([
            page.waitForLoadState('domcontentloaded'),
            page.click('input.loginBtn[type="submit"]'),
        ]);
        await page.waitForTimeout(1500);
        await shot(page, '02_after_login');

        const loggedIn = await page.locator('a:has-text("로그아웃")').first().isVisible().catch(() => false);
        if (!loggedIn) {
            log('!! 로그인 검증 실패 (로그아웃 링크 안 보임). 스크린샷 확인.');
        } else {
            log('OK 로그인 성공');
        }

        // ── Step 2: 월별현황 페이지로 진입 ────────────────────────
        log('STEP 2: 월별현황 페이지');
        await page.goto('https://www.foresttrip.go.kr/rep/or/sssn/monthRsrvtStatus.do?hmpgId=FRIP&menuId=001004',
            { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2000);
        await shot(page, '03_month_status_default');

        // ── Step 3: 필터 — 광주/전남 → 봉황산 → 5월 ─────────────
        log('STEP 3: 필터 채취 — 페이지 내 필터 셀렉터 검사');
        // 페이지에 어떤 select/input/button이 있는지 dump
        const filterDump = await page.evaluate(() => {
            const items = [];
            document.querySelectorAll('select, input[type="radio"], input[type="checkbox"], button').forEach(el => {
                items.push({
                    tag: el.tagName,
                    type: el.type,
                    id: el.id,
                    name: el.name,
                    cls: el.className,
                    text: (el.innerText || el.value || '').slice(0, 60),
                });
            });
            return items.slice(0, 200);
        });
        fs.writeFileSync(path.join(LOG_DIR, 'probe-filters.json'), JSON.stringify(filterDump, null, 2));
        log(`필터 후보 ${filterDump.length}개 → logs/probe-filters.json`);

        // 필터 수동 입력 (5개 필드만 채우면 됨)
        log('▶ 수동 필터 입력 (최대 180초 대기, 캘린더 로드되면 즉시 진행):');
        log('   1) 월       = 2026년 5월');
        log('   2) 지역     = 광주/전남');
        log('   3) 자연휴양림 = (공립)(여수시)봉황산자연휴양림');
        log('   4) 숙박시설  = 숙소');
        log('   5) 시설     = 시설 전체');
        log('   → 조회(돋보기) 클릭');
        log('   캘린더(객실 행 5개 이상 + "예/대/완" 셀)가 보이면 자동으로 다음 단계로 갑니다.');

        // 캘린더 로드 자동 감지 — 객실 라벨이 들어있는 td 5개 이상 + 상태 셀(예/대/완) 보이면 ready
        const calendarReady = await page.waitForFunction(() => {
            const trs = document.querySelectorAll('table tbody tr');
            if (trs.length < 5) return false;
            let labeled = 0, statusCells = 0;
            for (const tr of trs) {
                const labelText = (tr.cells[0]?.innerText || '').trim();
                if (/\[(개별동|본동|트리하우스|숲속의집|휴양관|연립동)\]|호\b/.test(labelText)) labeled++;
                for (let i = 1; i < tr.cells.length; i++) {
                    const t = (tr.cells[i].innerText || '').trim();
                    if (['예','대','완','휴','공','우','추'].includes(t)) statusCells++;
                }
            }
            return labeled >= 5 && statusCells >= 50;
        }, { timeout: 180000 }).then(() => true).catch(() => false);

        if (!calendarReady) {
            log('!! 180초 내에 캘린더 감지 실패. 그래도 현재 화면 상태로 다음 단계 진행합니다.');
        } else {
            log('OK 캘린더 로드 감지됨 → 다음 단계로');
        }
        await shot(page, '04_filtered_calendar');

        // ── Step 4: 캘린더 구조 dump ─────────────────────────────
        log('STEP 4: 캘린더 셀 구조 dump');
        const calendarDump = await page.evaluate(() => {
            // table > tbody > tr 모든 셀의 텍스트/클래스/data 속성 채집
            const rows = [];
            document.querySelectorAll('table').forEach((tbl, ti) => {
                const tableRows = [];
                tbl.querySelectorAll('tr').forEach(tr => {
                    const cells = [];
                    tr.querySelectorAll('th, td').forEach(td => {
                        cells.push({
                            tag: td.tagName,
                            text: (td.innerText || '').trim().slice(0, 40),
                            cls: td.className,
                            data: Object.assign({}, td.dataset),
                            href: td.querySelector('a')?.href || null,
                            onclick: td.getAttribute('onclick') || null,
                        });
                    });
                    if (cells.length) tableRows.push(cells);
                });
                rows.push({ tableIdx: ti, rowCount: tableRows.length, sample: tableRows.slice(0, 4) });
            });
            return rows;
        });
        fs.writeFileSync(path.join(LOG_DIR, 'probe-calendar.json'), JSON.stringify(calendarDump, null, 2));
        log(`테이블 ${calendarDump.length}개 → logs/probe-calendar.json`);

        // ── Step 5: 201호 5월 16일 셀 찾아 클릭 ─────────────────
        log('STEP 5: 201호 / 16일 셀 찾기');
        const targetClick = await page.evaluate(() => {
            // 201호 row 찾기
            const rows = document.querySelectorAll('table tbody tr');
            for (const tr of rows) {
                const label = (tr.cells[0]?.innerText || '').trim();
                if (!label.includes('201호')) continue;
                // 16일 셀 찾기 — 첫 셀이 라벨, 그 뒤 1일부터 시작
                // 5월 1일이 column index 1이라 가정 (스크린샷 기반)
                // 실제 구조에 따라 보정
                const dayCell = tr.cells[16];   // 라벨(0) + 1일(1) ... 16일(16)
                if (!dayCell) return { found: false, reason: '16일 셀 없음', cellsCount: tr.cells.length };
                return {
                    found: true,
                    label,
                    cellText: (dayCell.innerText || '').trim(),
                    cellCls: dayCell.className,
                    cellHTML: dayCell.outerHTML.slice(0, 300),
                    onclick: dayCell.getAttribute('onclick'),
                    aHref: dayCell.querySelector('a')?.href || null,
                };
            }
            return { found: false, reason: '201호 row 없음' };
        });
        log(`201호/16일: ${JSON.stringify(targetClick).slice(0, 500)}`);
        fs.writeFileSync(path.join(LOG_DIR, 'probe-target.json'), JSON.stringify(targetClick, null, 2));

        if (targetClick.found && (targetClick.cellText.includes('예') || targetClick.cellText.includes('대'))) {
            log('▶ 셀 클릭 시도');
            await page.evaluate(() => {
                const rows = document.querySelectorAll('table tbody tr');
                for (const tr of rows) {
                    const label = (tr.cells[0]?.innerText || '').trim();
                    if (label.includes('201호')) {
                        const cell = tr.cells[16];
                        // 셀 내부 a 또는 button을 우선 클릭
                        const clickable = cell.querySelector('a, button') || cell;
                        clickable.click();
                        return;
                    }
                }
            });
            await page.waitForTimeout(3000);
            await shot(page, '05_after_cell_click');

            // 모달/페이지 dump
            const afterClick = await page.evaluate(() => ({
                url: location.href,
                title: document.title,
                modalsVisible: [...document.querySelectorAll('.modal, .layer-popup, [class*="popup"]')]
                    .filter(el => el.offsetParent !== null)
                    .map(el => ({
                        cls: el.className,
                        text: (el.innerText || '').slice(0, 200),
                    })),
                buttonsVisible: [...document.querySelectorAll('button, a.btn, input[type="submit"]')]
                    .filter(el => el.offsetParent !== null)
                    .map(el => ({ text: (el.innerText || el.value || '').trim().slice(0, 30), id: el.id, cls: el.className }))
                    .slice(0, 30),
            }));
            fs.writeFileSync(path.join(LOG_DIR, 'probe-after-click.json'), JSON.stringify(afterClick, null, 2));
            log(`클릭 후 URL: ${afterClick.url}`);
            log(`보이는 버튼 ${afterClick.buttonsVisible.length}개, 모달 ${afterClick.modalsVisible.length}개`);
        } else {
            log(`셀 클릭 못함 — 상태: ${targetClick.cellText || targetClick.reason}`);
        }

        // ── Step 6: 예약 폼 페이지 진입 직후 dump (제출 직전 멈춤) ──
        log('▶ 수동 진행 (최대 300초):');
        log('   - 캘린더에서 예약가능(예) 셀 클릭');
        log('   - 팝업: 1박2일이 기본 선택되어 있으니 그대로 "확인" 클릭');
        log('   - 예약 폼 페이지 진입 → 자동 감지 + dump 후 종료');
        log('   ⚠️ "예약신청" 버튼은 절대 누르지 마세요!');
        log('   ⚠️ CAPTCHA / 약관 / 인원도 입력하지 마세요 (빈 상태 그대로 dump 합니다)');

        // 예약 폼 페이지 자동 감지: atmtcRsrvtPrvntChrct input 또는 약관 체크박스 또는 "예약신청" 버튼이 보이면 진입
        const formDetected = await page.waitForFunction(() => {
            // CAPTCHA 필드
            if (document.querySelector('input[name="atmtcRsrvtPrvntChrct"], #atmtcRsrvtPrvntChrct')) return true;
            // 약관 동의 + "예약신청" 텍스트 둘 다 있으면
            const txt = document.body.innerText || '';
            const hasReserveBtn = /예약신청|예약\s*하기/.test(txt);
            const hasAgreement  = /개인정보|약관|동의/.test(txt);
            const hasCaptchaTxt = /자동예약\s*방지|보안문자|숫자\s*입력/.test(txt);
            return hasReserveBtn && (hasAgreement || hasCaptchaTxt);
        }, { timeout: 300000 }).then(() => true).catch(() => false);

        if (!formDetected) {
            log('!! 300초 내에 예약 폼 페이지 미감지. 현재 상태 dump.');
            await shot(page, '06_form_not_detected');
        } else {
            log('OK 예약 폼 페이지 감지 → dump 시작');
            // 폼이 fully render 되도록 잠깐 대기
            await page.waitForTimeout(1500);
            await shot(page, '06_reservation_form');

            // 6-1. 페이지 전체 HTML 저장
            const html = await page.content();
            fs.writeFileSync(path.join(LOG_DIR, 'probe-form.html'), html);
            log(`폼 HTML 저장: logs/probe-form.html (${html.length} bytes)`);

            // 6-2. 핵심 element 구조화 dump
            const formStruct = await page.evaluate(() => {
                const out = {
                    url: location.href,
                    title: document.title,
                    forms: [],
                    captcha: null,
                    agreements: [],
                    submitButtons: [],
                    hiddenFields: [],
                    visibleInputs: [],
                };

                // form 단위
                document.querySelectorAll('form').forEach(f => {
                    out.forms.push({
                        id: f.id, name: f.name, action: f.action, method: f.method,
                        fieldCount: f.elements.length,
                    });
                });

                // CAPTCHA 후보 — name/id에 atmtcRsrvtPrvntChrct, captcha, secur 가 들어가는 모든 element
                const captchaInputs = document.querySelectorAll(
                    'input[name*="atmtc"], input[id*="atmtc"], input[name*="captcha" i], input[id*="captcha" i], input[name*="prvnt" i]'
                );
                captchaInputs.forEach(el => {
                    if (!out.captcha) out.captcha = { inputs: [], near: [] };
                    out.captcha.inputs.push({
                        tag: el.tagName, type: el.type, id: el.id, name: el.name,
                        placeholder: el.placeholder, value: el.value, maxLength: el.maxLength,
                        outerHTML: el.outerHTML.slice(0, 400),
                    });
                    // 같은 부모/형제 안에서 표시되는 숫자/이미지 찾기
                    const parent = el.closest('tr, div, fieldset, td, li') || el.parentElement;
                    if (parent) {
                        const imgs = parent.querySelectorAll('img');
                        const numTexts = (parent.innerText || '').match(/\b\d{4,8}\b/g) || [];
                        out.captcha.near.push({
                            parentTag: parent.tagName,
                            parentText: (parent.innerText || '').slice(0, 300),
                            images: [...imgs].map(im => ({ src: im.src, alt: im.alt, width: im.width, height: im.height })),
                            numericTextHits: numTexts.slice(0, 10),
                        });
                    }
                });

                // 약관 동의 체크박스
                document.querySelectorAll('input[type="checkbox"]').forEach(cb => {
                    const labelEl = document.querySelector(`label[for="${cb.id}"]`);
                    const labelText = labelEl ? (labelEl.innerText || '').trim() : (cb.parentElement?.innerText || '').trim().slice(0, 100);
                    out.agreements.push({
                        id: cb.id, name: cb.name, checked: cb.checked,
                        label: labelText.slice(0, 200),
                    });
                });

                // 제출 버튼
                document.querySelectorAll('button, a.btn, a.submitBtn, input[type="submit"], input[type="button"]').forEach(b => {
                    const text = (b.innerText || b.value || '').trim();
                    if (!text || text.length > 50) return;
                    if (b.offsetParent === null) return;   // hidden
                    if (/예약|신청|확인|동의|제출|submit/i.test(text)) {
                        out.submitButtons.push({
                            tag: b.tagName, type: b.type || null, id: b.id, cls: b.className,
                            text, onclick: b.getAttribute('onclick'), href: b.getAttribute('href'),
                        });
                    }
                });

                // 숨김 필드 (selectRsrvtCmpleView.do에 보내지는 값들 — _csrf, double-submit token 등)
                document.querySelectorAll('input[type="hidden"]').forEach(h => {
                    out.hiddenFields.push({ id: h.id, name: h.name, value: (h.value || '').slice(0, 80) });
                });

                // 보이는 일반 input (인원 / 박수 / 휴대폰 / 이메일 등)
                document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="submit"]):not([type="button"])').forEach(el => {
                    if (el.offsetParent === null) return;
                    out.visibleInputs.push({
                        tag: el.tagName, type: el.type, id: el.id, name: el.name,
                        placeholder: el.placeholder, value: el.value, readonly: el.readOnly, disabled: el.disabled,
                    });
                });

                return out;
            });

            fs.writeFileSync(path.join(LOG_DIR, 'probe-form-struct.json'), JSON.stringify(formStruct, null, 2));
            log(`폼 구조 dump 완료 → logs/probe-form-struct.json`);
            log(`  forms=${formStruct.forms.length}, hidden=${formStruct.hiddenFields.length}, ` +
                `captcha=${formStruct.captcha ? formStruct.captcha.inputs.length : 0}, ` +
                `agreements=${formStruct.agreements.length}, submitBtns=${formStruct.submitButtons.length}`);

            // 6-3. CAPTCHA 이미지가 있으면 별도 캡처
            if (formStruct.captcha && formStruct.captcha.near.some(n => n.images.length > 0)) {
                log('CAPTCHA 이미지 후보 감지됨 → 영역 캡처 시도');
                const captchaShot = path.join(SHOT_DIR, `${Date.now()}_captcha_region.png`);
                try {
                    const el = await page.locator('input[name*="atmtc"], input[id*="atmtc"]').first();
                    const parent = el.locator('xpath=ancestor::tr[1] | ancestor::div[1]').first();
                    await parent.screenshot({ path: captchaShot });
                    log(`CAPTCHA 영역 스크린샷: ${path.basename(captchaShot)}`);
                } catch (e) {
                    log(`  CAPTCHA 영역 캡처 실패: ${e.message}`);
                }
            }

            log('=== dump 완료. "예약신청" 누르지 마시고 수동으로 페이지 닫아주세요 ===');
        }

        log('=== 완료. logs/ 폴더와 screenshots/probe/ 확인 ===');
    } catch (e) {
        log(`!! 오류: ${e.message}`);
        await shot(page, 'fatal_error');
    } finally {
        log('브라우저는 열어둡니다. 수동으로 닫아주세요. (.edge-profile에 쿠키/캐시 보존됨)');
    }
})();
