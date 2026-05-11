// 월별현황조회 페이지 필터 자동화
// cascading dropdown: srchSido → srchInstt → srchForest → srchForest2 → searchBtn

async function applyMonthlyFilter(page, opts) {
    const { yearMonth, sidoValue, insttKeyword, lodgingLabel = '숙소' } = opts;

    // 1. 월
    await page.selectOption('#monthSelectBox', yearMonth);

    // 2. 시/도
    await page.selectOption('#srchSido', sidoValue);
    // 자연휴양림 옵션이 채워질 때까지 대기 (옵션 ≥2)
    await page.waitForFunction(() => {
        const sel = document.querySelector('#srchInstt');
        return sel && sel.options.length >= 2;
    }, { timeout: 8000 });

    // 3. 자연휴양림 — option text에 키워드 포함되는 첫 항목 선택
    const insttValue = await page.evaluate((kw) => {
        const sel = document.querySelector('#srchInstt');
        if (!sel) return null;
        for (const opt of sel.options) {
            if (opt.value && (opt.text || '').includes(kw)) return opt.value;
        }
        return null;
    }, insttKeyword);
    if (!insttValue) throw new Error(`자연휴양림 옵션 못 찾음: "${insttKeyword}"`);
    await page.selectOption('#srchInstt', insttValue);
    await page.waitForFunction(() => {
        const sel = document.querySelector('#srchForest');
        return sel && sel.options.length >= 2;
    }, { timeout: 8000 });

    // 4. 숙박시설 — "숙소"
    const lodgingValue = await page.evaluate((label) => {
        const sel = document.querySelector('#srchForest');
        if (!sel) return null;
        for (const opt of sel.options) {
            if (opt.value && (opt.text || '').trim() === label) return opt.value;
        }
        // 부분 일치 fallback
        for (const opt of sel.options) {
            if (opt.value && (opt.text || '').includes(label)) return opt.value;
        }
        return null;
    }, lodgingLabel);
    if (!lodgingValue) throw new Error(`숙박시설 옵션 못 찾음: "${lodgingLabel}"`);
    await page.selectOption('#srchForest', lodgingValue);
    // srchForest2 cascading 짧게 (대부분 즉시)
    await page.waitForTimeout(300);

    // 5. 시설 전체는 기본 ""(첫 옵션) — 그대로 두고 조회
    // 6. 검색
    await page.click('#searchBtn');

    // 캘린더 로드 대기. 안정화 실패해도 throw 안 함 — 호출자가 stale 상태로라도 셀 검색 시도
    try { await waitCalendarStable(page); } catch { await page.waitForTimeout(1000); }
}

// 좌측 라벨 li 개수 == 우측 tr 개수, 셀 ≥ tr × 5, 그리고 그 카운트가 500ms간 변화 없을 때 안정으로 판정
//   선착순 경쟁 환경 — 빠른 진입 우선. 안정 못 되면 호출자가 stale 상태로 셀 검색 시도.
async function waitCalendarStable(page, { timeout = 12000, stableMs = 500, minRows = 2 } = {}) {
    const start = Date.now();
    let lastSig = '';
    let stableSince = 0;
    while (Date.now() - start < timeout) {
        const sig = await page.evaluate(() => {
            const labels = document.querySelectorAll('a[href="#dtlView"][title]').length;
            const rows   = document.querySelectorAll('#dayListTbody > tr').length;
            const cells  = document.querySelectorAll('#dayListTbody a.rsrvtSelectBtn[data-no-1]').length;
            // 우측 tr 중 셀이 0개인 빈 tr 개수 (loading row)
            let emptyRows = 0;
            document.querySelectorAll('#dayListTbody > tr').forEach(tr => {
                if (tr.querySelectorAll('a.rsrvtSelectBtn[data-no-1]').length === 0) emptyRows++;
            });
            return { labels, rows, cells, emptyRows };
        });
        const ok = sig.labels >= minRows && sig.rows >= minRows
                && sig.labels === sig.rows
                && sig.emptyRows === 0
                && sig.cells >= sig.rows * 5;   // 휴무 많은 휴양림 대응 — 평균 ≥5셀/행이면 OK
        const sigStr = `${sig.labels}/${sig.rows}/${sig.cells}/${sig.emptyRows}`;
        if (ok) {
            if (sigStr === lastSig) {
                if (Date.now() - stableSince >= stableMs) return sig;
            } else {
                lastSig = sigStr;
                stableSince = Date.now();
            }
        } else {
            lastSig = sigStr;
            stableSince = 0;
        }
        await page.waitForTimeout(100);   // 폴링 100ms (200ms → 절반)
    }
    throw new Error(`캘린더 안정화 타임아웃 (${timeout}ms). 마지막 시그니처: ${lastSig}`);
}


// 휴양림별 프리셋 — 필터값 + 운영 메타(예약 오픈 / 박수 / 정기휴무) + 비고
//   regularClosed(date, ctx): 정기 휴무 여부. ctx = { isHoliday }
//   openCron: { kind: 'monthly'|'weekly', day?, dow?, hour } — 작업스케줄러 산출용
//   maxNights/maxRooms: 휴양림별 1회 예약 가능 최대치
//   notes: 운영 특이사항 한 줄 메모
// 활성 4개 — 순회 우선순위 순서대로 (Object.entries 반환 순서 = for문 순회 순서)
//   1) 수락산동막골 → 2) 신시도 → 3) 무의도 → 4) 송이밸리
// 그 외는 모두 블록 주석 처리(필요 시 주석 해제). 거리/우선순위 사유로 비활성.
const PRESETS = {
    // ── 1순위: suraksan (서울/인천/경기) ────────────────────
    suraksan: {       // 수락산 동막골 자연휴양림 (수락휴) — ID02030129 / 노원구
        sidoValue: '1',
        insttKeyword: '수락산동막골',
        lodgingLabel: '숙소',
        openCron: { kind: 'monthly', day: 10, hour: 14 },
        maxNights: 1, maxRooms: 1,
        roomCapacities: { '2인': 11, '4인': 12, '6인': 2 },   // 총 25
        targetCapacities: ['2인', '4인'],   // 첫 번째가 가장 우선 (+20)
        regularClosed: (date) => date.getUTCDay() === 2,   // 매주 화요일 (공휴일이면 다음날 휴무)
        notes: '매월 10일 14시 오픈 / 1박2일·1객실 / 매주 화요일 정기휴무',
    },

    // ── 2순위: sinsido (전북 군산) ──────────────────────────
    sinsido: {        // 신시도자연휴양림
        sidoValue: '5',
        insttKeyword: '신시도',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        roomCapacities: { '4인': 45, '5인': 8 },   // 총 53 (2인실 없음)
        targetCapacities: ['4인'],
        regularClosed: (date, ctx) => {
            if (date.getUTCDay() !== 2) return false;
            return !ctx?.isHoliday;
        },
        notes: '전북 군산 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·5객실 / 매주 화요일 휴관(공휴일이면 운영)',
    },

    // ── 3순위: muuido (인천) ────────────────────────────────
    muuido: {         // 무의도자연휴양림 — 객실만 타깃 (야영장 제외)
        sidoValue: '1',
        insttKeyword: '무의도',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        roomCapacities: { '5인': 19, '6인': 2 },   // 총 21 (2인·4인실 없음)
        targetCapacities: ['5인'],
        regularClosed: (date, ctx) => {
            if (date.getUTCDay() !== 2) return false;
            return !ctx?.isHoliday;
        },
        notes: '매주 수요일 09시 오픈(6주차 월요일까지) / 객실만 / 3박4일·5객실 / 매주 화요일 휴무(공휴일이면 운영)',
    },

    // ── 4순위: songivalley (강원) ───────────────────────────
    songivalley: {    // 송이밸리자연휴양림
        sidoValue: '2',
        insttKeyword: '송이밸리',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 4, maxRooms: 3,
        roomCapacities: { '4인': 10, '5인': 9, '6인': 4 },   // 총 23 (2인실 없음)
        targetCapacities: ['4인'],
        regularClosed: (date) => {
            if (date.getUTCDay() !== 2) return false;
            const next = new Date(date.getTime() + 7 * 86400_000);
            return next.getUTCMonth() !== date.getUTCMonth();
        },
        notes: '강원 / 매주 수요일 09시 rolling 오픈(6주차 화요일까지) / 4박5일·3객실 / 매월 마지막 주 화요일 정기휴관',
    },

    // ══════════════════════════════════════════════════════════════
    // 비활성 — 우선순위/거리 사유로 순회 제외. 필요 시 블록 주석 해제.
    // ══════════════════════════════════════════════════════════════

    // ── sidoValue: '1' (서울/인천/경기) — 비활성 ────────────
    /*
    uiwang_barasan: { // 의왕 바라산자연휴양림
        sidoValue: '1',
        insttKeyword: '바라산',
        lodgingLabel: '숙소',
        openCron: { kind: 'monthly', day: 11, hour: 9 },
        maxNights: 2, maxRooms: 5,
        regularClosed: (date) => {
            const dow = date.getUTCDay();
            const day = date.getUTCDate();
            return dow === 3 && day >= 8 && day <= 14;
        },
        notes: '매월 11일 09시 오픈 / 2박3일·5객실 / 둘째 주 수요일 객실점검 휴무 (성수기 포함)',
    },
    seokmodo: {       // 석모도자연휴양림 — 강화군
        sidoValue: '1',
        insttKeyword: '석모도',
        lodgingLabel: '숙소',
        openCron: { kind: 'monthly', day: 1, hour: 9 },
        bookingWindowMonths: 2,
        maxNights: 3, maxRooms: 3,
        regularClosed: () => false,
        notes: '매월 1일 09시 오픈(다음달 말일까지) / 객실 / 3박4일·3객실 / 정기휴무 없음',
    },
    */

    // ── sidoValue: '2' (강원) — 비활성 ──────────────────────
    /*
    imhae: {          // 임해자연휴양림
        sidoValue: '2',
        insttKeyword: '임해',
        lodgingLabel: '숙소',
        openCron: { kind: 'monthly', day: 1, hour: 9 },
        bookingWindowMonths: 2,
        maxNights: 3, maxRooms: 3,
        regularClosed: () => false,
        notes: '강원 / 매월 1일 09시 오픈(다음달 말일까지) / 3박4일·3객실 / 정기휴관 없음',
    },
    */

    // ── sidoValue: '4' (대전/충남) — 비활성 ─────────────────
    /*
    anmyeondo: {      // 안면도자연휴양림 — 충남 태안군
        sidoValue: '4',
        insttKeyword: '안면도',
        lodgingLabel: '숙소',
        openCron: null,
        lotteryWindow: { startDay: 1, endDay: 4 },
        maxNights: 3, maxRooms: 3,
        regularClosed: (date, ctx) => {
            const month = date.getUTCMonth() + 1;
            const day = date.getUTCDate();
            const dow = date.getUTCDay();
            if (month === 7 || month === 8) return false;
            const isFirstWed = dow === 3 && day >= 1 && day <= 7;
            const isThirdWed = dow === 3 && day >= 15 && day <= 21;
            if ((isFirstWed || isThirdWed) && !ctx?.isHoliday) return true;
            if (dow === 4) {
                const prevDay = day - 1;
                const prevWasFirstWed = prevDay >= 1 && prevDay <= 7;
                const prevWasThirdWed = prevDay >= 15 && prevDay <= 21;
                if ((prevWasFirstWed || prevWasThirdWed) && ctx?.yesterdayIsHoliday) return true;
            }
            return false;
        },
        notes: '충남 태안 / 매월 1~4일 추첨 → 잔여는 사전 공지 일시 / 3박4일·3객실 / 첫째·셋째 수요일 휴관(공휴일이면 다음날, 7~8월 성수기 휴관 없음)',
    },
    wonsando: {       // 원산도자연휴양림 — 충남 보령
        sidoValue: '4',
        insttKeyword: '원산도',
        lodgingLabel: '숙소',
        openCron: null,
        lotteryWindow: { startDay: 1, endDay: 4 },
        maxNights: 3, maxRooms: 3,
        regularClosed: (date, ctx) => {
            const month = date.getUTCMonth() + 1;
            const day = date.getUTCDate();
            const dow = date.getUTCDay();
            if (month === 7 || month === 8) return false;
            const isFirstWed = dow === 3 && day >= 1 && day <= 7;
            const isThirdWed = dow === 3 && day >= 15 && day <= 21;
            if ((isFirstWed || isThirdWed) && !ctx?.isHoliday) return true;
            if (dow === 4) {
                const prevDay = day - 1;
                const prevWasFirstWed = prevDay >= 1 && prevDay <= 7;
                const prevWasThirdWed = prevDay >= 15 && prevDay <= 21;
                if ((prevWasFirstWed || prevWasThirdWed) && ctx?.yesterdayIsHoliday) return true;
            }
            return false;
        },
        notes: '충남 보령 / 매월 1~4일 추첨 → 잔여는 사전 공지 일시 / 3박4일·3객실 / 첫째·셋째 수요일 휴관(공휴일이면 다음날, 7~8월 성수기 휴관 없음)',
    },
    */

    // ── sidoValue: '5' (전북) — 비활성 ──────────────────────
    /*
    byeonsan: {       // 변산자연휴양림 — 전북 부안
        sidoValue: '5',
        insttKeyword: '변산',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        regularClosed: (date, ctx) => {
            if (date.getUTCDay() !== 2) return false;
            return !ctx?.isHoliday;
        },
        notes: '전북 부안 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·5객실 / 매주 화요일 휴관(공휴일이면 운영)',
    },
    */

    // ── sidoValue: '6' (광주/전남) — 거리상 비활성 ──────────
    /*
    bonghwangsan: {   // 여수 봉황산 자연휴양림 — ID02030097
        sidoValue: '6',
        insttKeyword: '봉황산',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 2,
        regularClosed: (date, ctx) => {
            const month = date.getUTCMonth() + 1;
            const dow = date.getUTCDay();
            if (month === 7 || month === 8) return false;
            if (dow === 2) return !ctx?.isHoliday;
            if (dow === 3 && ctx?.yesterdayIsHoliday) return true;
            return false;
        },
        notes: '여수 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·2객실 / 매주 화요일 휴관(공휴일이면 다음날, 7~8월 성수기 휴관 없음)',
    },
    jeamsan: {        // 제암산자연휴양림 — 전남
        sidoValue: '6',
        insttKeyword: '제암산',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 10 },
        bookingWindowWeeks: 3,
        maxNights: 3, maxRooms: 5,
        regularClosed: () => false,
        notes: '전남 / 매주 수요일 10시 오픈(3주차 화요일까지) / 3박4일·5객실 / 정기휴무 없음',
    },
    cheongwansan: {   // 천관산자연휴양림 — 전남 장흥
        sidoValue: '6',
        insttKeyword: '천관산',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        regularClosed: (date, ctx) => {
            if (date.getUTCDay() !== 2) return false;
            return !ctx?.isHoliday;
        },
        notes: '전남 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·5객실 / 매주 화요일 휴관(공휴일이면 운영)',
    },
    palyeongsan: {    // 팔영산자연휴양림 — 전남 고흥
        sidoValue: '6',
        insttKeyword: '팔영산',
        lodgingLabel: '숙소',
        openCron: { kind: 'monthly', day: 1, hour: 9 },
        bookingWindowMonths: 2,
        maxNights: 2, maxRooms: 5,
        regularClosed: (date) => date.getUTCDay() === 2,
        notes: '전남 고흥 / 매월 1일 09시 오픈(다음달 말일까지) / 2박3일·5객실 / 매주 화요일 휴무',
    },
    wando: {          // 전라남도 완도자연휴양림
        sidoValue: '6',
        insttKeyword: '완도',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        regularClosed: (date, ctx) => {
            const dow = date.getUTCDay();
            if (dow === 2) return !ctx?.isHoliday;
            if (dow === 3 && ctx?.yesterdayIsHoliday) return true;
            return false;
        },
        notes: '전남 완도 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·5객실 / 매주 화요일 휴관(공휴일이면 다음날)',
    },
    */

    // ── sidoValue: '8' (부산/경남) — 거리상 비활성 ──────────
    /*
    sacheon_cable: {  // 사천 케이블카 자연휴양림 — 경남 사천
        sidoValue: '8',
        insttKeyword: '사천',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 2, maxRooms: 2,
        regularClosed: (date) => date.getUTCDay() === 2,
        notes: '경남 사천 / 매주 수요일 09시 오픈(6주차 화요일까지) / 2박3일·2객실 / 매주 화요일 휴무',
    },
    namhae_pyeonbaek: { // 남해편백자연휴양림 — 경남 남해
        sidoValue: '8',
        insttKeyword: '남해편백',
        lodgingLabel: '숙소',
        openCron: { kind: 'weekly', dow: 3, hour: 9 },
        bookingWindowWeeks: 6,
        maxNights: 3, maxRooms: 5,
        regularClosed: (date, ctx) => {
            if (date.getUTCDay() !== 2) return false;
            return !ctx?.isHoliday;
        },
        notes: '경남 남해 / 매주 수요일 09시 오픈(6주차 월요일까지) / 3박4일·5객실 / 매주 화요일 휴관(공휴일이면 운영)',
    },
    */
};

// 시도 코드 → 한글 이름 (#srchSido option 텍스트와 동일)
const SIDO_NAMES = {
    '1': '서울/인천/경기', '2': '강원',     '3': '충북',     '4': '대전/충남',
    '5': '전북',          '6': '광주/전남', '7': '대구/경북', '8': '부산/경남', '9': '제주',
};

// PRESET → 사람이 읽는 한글 라벨 (예: "광주/전남 봉황산")
function presetLabel(preset) {
    const sido = SIDO_NAMES[preset.sidoValue] || preset.sidoValue;
    return `${sido} ${preset.insttKeyword}`;
}

module.exports = { applyMonthlyFilter, PRESETS, waitCalendarStable, SIDO_NAMES, presetLabel };
