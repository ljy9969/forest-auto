// 수락산 동막골 자연휴양림 - 객실 우선순위 매핑
// goodsClssCd: 01001=트리하우스, 01002=개별동, 01003=본동

const ROOMS = [
    // 1순위 — 개별동 13호 수락산의 푸른밤
    { rank: 1, building: '개별동', goodsClssCd: '01002', roomNo: 13, name: '수락산의 푸른밤', capacity: 2, area: 23, fee: 90000 },

    // 2순위 — 개별동 9호 수락의 휴일
    { rank: 2, building: '개별동', goodsClssCd: '01002', roomNo: 9,  name: '수락의 휴일',     capacity: 2, area: 23, fee: 90000 },

    // 3순위 — 트리하우스 14, 15호 (4인실) — 16호는 식사패키지(420k+)라 제외
    //   fee = 비수기/주중 기준 (성수기·주말 250,000) / area = 사이트 미공개
    { rank: 3, building: '트리하우스', goodsClssCd: '01001', roomNo: 14, name: '별 헤는 밤',     capacity: 4, area: 33, fee: 250000 },
    { rank: 3, building: '트리하우스', goodsClssCd: '01001', roomNo: 15, name: 'B612(어린왕자)', capacity: 4, area: 33, fee: 250000 },

    // 4순위 — 본동 17~20, 22~25 (21호 푸른 하늘 = 장애인실 제외)
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 17, name: '수락 638',        capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 18, name: '산들바람',        capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 19, name: '풍경소리',        capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 20, name: '구름산책',        capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 22, name: '종이비행기',      capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 23, name: '노을 질 무렵',    capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 24, name: '나비의 꿈',       capacity: 2, area: 23, fee: 70000 },
    { rank: 4, building: '본동',   goodsClssCd: '01003', roomNo: 25, name: '새벽공기',        capacity: 2, area: 23, fee: 70000 },
];

// 요일 우선순위: 토 = 공휴일(다음날도 휴일) > 금 > 공휴일(다음날 영업일)
const DAY_PRIORITY = {
    saturday:    300,    // 토 (다음날 일=휴일)
    holiday:     300,    // 공휴일 + 다음날도 휴일 (예: 5/24 일+부처님 → 5/25 대체) — 토와 동급
    friday:      100,    // 금(비공휴일, 다음날 토=휴일)
    holidayLone:  50,    // 공휴일이지만 다음날 영업일 (예: 5/5 화 어린이날 → 5/6 수, 5/25 월 대체 → 5/26 화)
    other:      -1000,
};

// 운영 규칙 (인원수는 사이트가 객실 capacity로 자동 적용 — 코드 입력 없음)
const RULES = {
    NIGHTS: 1,                  // 1박2일 고정
    MONTHLY_CAP: Infinity,      // 잔여 한정이라 캡 없음 (7일 우선예약 후 잔여만 풀림)
    NO_CONSECUTIVE_DAYS: true,  // 잡은 날짜와 연속(전날·당일·다음날) 금지 — 1박2일 체크아웃 충돌 방지
    HMPG_ID: 'ID02030129',
    KEYWORD: '수락산 동막골 자연휴양림',
};

function scoreCandidate({ rank, dayKind }) {
    let score = 0;
    score += DAY_PRIORITY[dayKind] ?? DAY_PRIORITY.other;
    score += (rank === 1 ? 100 : rank === 2 ? 50 : rank === 3 ? 30 : 10);
    return score;
}

// 후보 ymd가 이미 잡힌 날짜들과 연속(전날/당일/다음날)인지
function isConsecutive(candYmd, bookedYmds) {
    const cand = new Date(candYmd + 'T00:00:00Z').getTime();
    const day = 86400000;
    return bookedYmds.some(ymd => {
        const b = new Date(ymd + 'T00:00:00Z').getTime();
        return Math.abs(cand - b) <= day;   // -1, 0, +1일 차단
    });
}

function isoWeek(d) {
    // ISO 8601 week number, returned as "YYYY-Wxx"
    const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const weekNum = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
    return `${date.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;
}

module.exports = { ROOMS, DAY_PRIORITY, RULES, scoreCandidate, isoWeek, isConsecutive };
