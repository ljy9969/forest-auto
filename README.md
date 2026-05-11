# 숲나들e 자연휴양림 예약 자동화 🌲

**숲나들e 통합예약 플랫폼** — cascading 필터 + 캘린더 ajax 안정화 + 다중 PSM CAPTCHA OCR(병렬) + 결제완료 도달까지 end-to-end 자동화.
**Hunt 트랙 운영 중**: 매일 09:00~23:30 30분 간격으로 4개 활성 휴양림 순회하며 토/공휴일+다음날휴일 가용 슬롯 사냥.

---

## 🏞 활성 휴양림 (4개) — 순회 우선순위 순

| # | 키 | 휴양림 | 시도 | 오픈 | 박수 | 객실 | 인실 구성 (`roomCapacities`) | 타깃 (`targetCapacities`) | 정기휴무 |
|---|----|-------|------|------|------|------|-----------------------------|--------------------------|----------|
| 1 | `suraksan` | 수락산 동막골 | 1 (서울/인천/경기) | 매월 10일 14:00 | 1박 | 1 | 2인 11 / 4인 12 / 6인 2 (총 25) | **2인** + 4인 | 매주 화 |
| 2 | `sinsido` | 전북 군산 신시도 | 5 (전북) | 매주 수 09:00 (6주차 월까지) | 3박 | 5 | 4인 45 / 5인 8 (총 53) | 4인 | 매주 화 (공휴일 운영) |
| 3 | `muuido` | 인천 무의도 | 1 | 매주 수 09:00 (6주차 월까지) | 3박 | 5 | 5인 19 / 6인 2 (총 21) | 5인 | 매주 화 (공휴일 운영) |
| 4 | `songivalley` | 강원 송이밸리 | 2 (강원) | 매주 수 09:00 rolling (6주차 화까지) | 4박 | 3 | 4인 10 / 5인 9 / 6인 4 (총 23) | 4인 | 매월 마지막 주 화 |

> **2인실은 `suraksan`에만 존재.** 다른 곳은 4인 또는 5인실만. `targetCapacities` 첫 번째 인실은 +20 가산점(예: suraksan에서 2인실은 4인실보다 우선).

### 비활성 13개 (filters.js 블록 주석)
- sido 1: `uiwang_barasan`, `seokmodo`
- sido 2: `imhae`
- sido 4 (대전/충남): `anmyeondo`, `wonsando`
- sido 5: `byeonsan`
- sido 6 (광주/전남): `bonghwangsan`, `jeamsan`, `cheongwansan`, `palyeongsan`, `wando`
- sido 8 (부산/경남): `sacheon_cable`, `namhae_pyeonbaek`

거리/우선순위 사유로 비활성. 필요 시 `filters.js`에서 `/* */` 블록 주석 해제하면 즉시 활성화.

---

## 🎯 후보 산정 정책

### 후보 요일 점수
| 카테고리 | 점수 | 정의 |
|---------|------|------|
| `saturday` | **300** | 토 (다음날 일=휴일) |
| `holiday` | **300** | 공휴일 + **다음날도 휴일** (대체공휴일 / 토 / 일) |
| `friday` | 100 | 금(비공휴일, 다음날 토=휴일) |
| `holidayLone` | 50 | 공휴일이지만 **다음날 영업일** (예: 5/5 화 어린이날) |
| `other` | -1000 | 그 외 (제외) |

### 객실/요일 필터
- `targetCapacities` (휴양림별 동적): 2인/4인/5인 등 인실 패턴
- `ELIGIBLE_KINDS = {'saturday', 'holiday'}` — friday / holidayLone 제외
- 첫 번째 `targetCapacities`는 +20 가산점

### 점수 합산 예시 (suraksan, targetCapacities=['2인','4인'])
| 객실 | 요일 | 상태 | 합계 |
|-----|------|------|------|
| 2인실 | 토 | 예 | 300+20+5 = **325** |
| 2인실 | 토 | 대 | 300+20 = 320 |
| 2인실 | 공휴일+다음날휴일 | 예 | 300+20+5 = **325** |
| 4인실 | 토 | 예 | 300+5 = 305 |
| 4인실 | 토 | 대 | 300 = 300 |

> 일요일 단독 공휴일은 **다음날도 공휴일**(대체공휴일)이어야만 후보.
> 정기휴무는 휴양림별 `regularClosed(date, ctx)` 함수로 정의. ctx에 `isHoliday`/`yesterdayIsHoliday`.
> 공휴일은 공공데이터 특일정보 API로 대상달 + 다음달 합쳐서 fetch (월말 일+공휴일 케이스 대응).

---

## 🌐 사이트 구조

### URL 시퀀스
| 단계 | URL |
|------|-----|
| 메인 워밍업 | `/main.do` |
| 로그인 | `/com/login.do?hmpgId=ID02030129&targetUrl=...` |
| 월별현황 | `/rep/or/sssn/monthRsrvtStatus.do?hmpgId=FRIP&menuId=001004` |
| NetFunnel | `https://nf.foresttrip.go.kr/ts.wseq` (action7/8, service_1) |
| 셀 클릭 핸들러 | `/rep/or/sssn/selectGoodsRsrvtPssblListYn.do` |
| 박수 팝업 | `/rep/or/popupMonthRsrvtSelect.do?goodsId=...&useDt=...` |
| 예약 폼 정보 | `/rep/or/innerFcfsRsrvtPssblGoodsDtl.do` |
| **예약 제출** | `POST /rep/or/sssn/selectRsrvtCmpleView.do` (form-urlencoded) |
| 결제대기내역 | `/rep/mypage/selectSttlmWtng.do` |

### 핵심 셀렉터
| 영역 | 셀렉터 |
|------|-------|
| 로그인 ID / PW | `#mmberId` / `#gnrlMmberPssrd` |
| 로그인 버튼 | `input.loginBtn[type="submit"]` |
| 월 / 시도 / 휴양림 / 숙박시설 / 시설 | `#monthSelectBox` / `#srchSido` / `#srchInstt` / `#srchForest` / `#srchForest2` |
| 조회 버튼 | `#searchBtn` |
| 좌측 라벨 | `div.list_left a[href="#dtlView"][title]` (li 단위) |
| 우측 셀 행렬 | `div.list_right table#dayListTable tbody#dayListTbody > tr` |
| 가용 셀 | `a.rsrvtSelectBtn[data-no][data-no-1]` (`data-no`=goodsId, `data-no-1`=YYYYMMDD) |
| 셀 상태 | `span.apt_mark` 텍스트 ("예/대/완/우/추/공/휴") |
| CAPTCHA 이미지 / 새로고침 / 입력 | `#captchaImg` / `#clickRefreshBtn` / `#atmtcRsrvtPrvntChrct` |
| 약관 동의 / 예약신청 | `#chkAgree` / `#btnRsrvtSave` |

### 좌우 분리 + 인덱스 매칭
```
div#monthRsrvtList.fast_list.monthTable
├── div.list_left
│     └── ul > li[i] > div > a[href="#dtlView"][title="[건물]객실명 (정원/면적)"]
└── div.list_right
      └── table#dayListTable > tbody#dayListTbody > tr[i]
            └── td.sat/.sun/...
                  └── a.rsrvtSelectBtn[data-no][data-no-1] > span.apt_mark[title="객실명 YYYY.MM.DD"]
```

### 캘린더 안정화 (`waitCalendarStable`)
ajax 점진 렌더링 → 시그니처 **500ms 동안 변화 없을 때**까지 폴링 (timeout 12s, 100ms 간격):
- `labels` ≥ 2, `rows` ≥ 2, `labels === rows`, `emptyRows === 0`, `cells ≥ rows × 5`

안정화 실패해도 abort 안 함 — stale 상태로라도 셀 검색 시도 → 자연스레 `no-slot`으로 빠짐.

---

## 🤖 흐름 (`scripts/live-reserve.js`)

```
0. 메인 워밍업 (/main.do) — 1회만
1. 로그인 (#mmberId/#gnrlMmberPssrd → input.loginBtn) — 세션 유지 시 생략
2. 공휴일 fetch (대상달 + 다음달) — 1회만

3. for each (name, preset) of PRESETS  ← 활성 4개 순회 (진행 카운터 N/4)
   3-1. 월별현황 navigate
   3-2. applyMonthlyFilter — cascading 5필터 + waitCalendarStable
   3-3. 후보 산출:
        - dateCands = buildDateCandidates(year, month, holidays, preset.regularClosed)
        - 객실 × 후보 매칭: preset.targetCapacities + ELIGIBLE_KINDS + 첫 인실 +20 가산점
        - finalScore 내림차순 정렬
   3-4. tryList[0] 시도:
        ├─ 셀 클릭 (span.apt_mark → a → force → element.click 4단 fallback)
        ├─ 박수 팝업 "확인" (1박2일 기본)
        ├─ #atmtcRsrvtPrvntChrct 등장 대기
        ├─ CAPTCHA + 제출 루프 (최대 8회):
        │   - solveCaptcha: psm 7/8/13 **Promise.all 병렬 OCR** + 다수결
        │   - #atmtcRsrvtPrvntChrct.fill + #chkAgree.check + #btnRsrvtSave.click
        │   - 500ms 대기 (confirm "~하시겠습니까" + 서버 응답 alert)
        │   - reached 1차 판정: h2.container_title==='예약완료' && URL.includes('selectRsrvtCmpleView')
        │     OR h2==='결제대기내역' && URL.includes('selectSttlmWtng')
        │   - 오답 alert → 사이트 자동 새 캡차 → 800ms → 다음 attempt
        ├─ reached 후 500ms 대기 + 2차 검증 (false positive 차단)
        └─ 정보 파싱: .stay_result_border (시설/기준인원/이용일/.total .mn_num/만기일)
   3-5. 성공 시 즉시 Discord 알림 + reserved 누적
   3-6. 다음 휴양림 전 800ms

4. 최종 요약: ⏱ 총 소요(N분 M초) + 예약 N건 + 스킵 M건 + JSON dump
5. 5초 후 ctx.close() 자동 종료
```

### CAPTCHA OCR 정확도/속도
- `tesseract.js` + `eng.traineddata` (송파 테니스에서 복사)
- **3개 PSM 모드 `Promise.all` 병렬 시도** (직렬 대비 ~3배 가속, ~700ms)
- **다수결**: 동일 6자리가 2회 이상이면 채택 (단일 ~75% → 다수결 ~92%)
- 입력 틀린 경우 사이트가 자동 캡차 갱신 → `#clickRefreshBtn` 직접 호출 불필요
- 라이브 평균: 1~3 OCR 시도로 통과

### reached 판정 (false positive 차단 2단계)
폼 페이지에 결제 금액 안내 박스가 있어서 텍스트 매칭만으론 false positive 발생 → **h2 + URL 동시 매칭 + 0.5초 대기 후 2차 검증**.

### dialog 핸들러 분리
- `~하시겠습니까` (confirm) → log만, `dialogState.last` 저장 X
- alert (에러) → `dialogState.last` 저장 → CAPTCHA 오답/약관/기타 분기 처리

### 로그 포맷
- **타임스탬프 압축** — 같은 날짜 안에서는 `[HH:MM:SS]`만, 날짜 바뀔 때만 풀스탬프
- **휴양림 한글 라벨** — `presetLabel(preset)` → `"서울/인천/경기 수락산동막골"` (시도+휴양림명)
- **자동 종료** — 5초 후 `ctx.close()` (작업 스케줄러 안전 운영용)

예시:
```
[26-05-02(토) 15:30:25] STEP 0: 메인 워밍업
[15:30:30] STEP 1: 로그인
[15:30:36] ========== 1/4 [서울/인천/경기 수락산동막골] ==========
[15:30:36]   매월 10일 14시 오픈 / 1박2일·1객실 / 매주 화요일 정기휴무
[15:30:42]   매칭 객실 23개 (대상: 2인+4인; 2인 11, 4인 12) / 가용 슬롯 N건
...
[15:31:38] ⏱ 총 소요: 1분 12초
[15:31:38] 5초 후 브라우저 자동 종료...
```

---

## 🎯 Hunt 트랙 (취소분 사냥)

매일 09:00~23:30 30분 간격으로 활성 4개 휴양림 순회하며 토/공휴일+다음날휴일 가용 슬롯을 사냥.

### 흐름
```
run-hunt.vbs (cmd 창 숨김)
   ↓
run-hunt.bat (HUNT=true + HEADLESS=true 환경변수)
   ↓
node scripts/live-reserve.js  (백그라운드 headless — 화면에 창 안 뜸)
   ↓
4개 휴양림 batch (suraksan → sinsido → muuido → songivalley)
   ↓
각 휴양림에서 targetCapacities + 토/공휴일(다음날휴일) 슬롯 1건 시도
   ↓
성공 시 즉시 Discord 알림 + 사이클 종료 시 요약 (성공 1건 이상일 때만)
   ↓
5초 후 브라우저 자동 종료
```

> **Headless 모드** — `HEADLESS=true` 설정 시 viewport `1920×1200` 가상 창으로 백그라운드 실행. 사용자 화면 안 가림. 디버깅 시 `run-hunt.bat`에서 `set HEADLESS=true` 줄 제거하면 headful로 동작.

### 작업 스케줄러 등록 (관리자 PowerShell)
```powershell
schtasks /Delete /TN "ForestTrip_Hunt" /F 2>$null
schtasks /Create /TN "ForestTrip_Hunt" `
  /TR "wscript.exe D:\source\JEON2\forest-auto\run-hunt.vbs" `
  /SC DAILY /ST 08:55 /RI 30 /DU 14:35 /F /RL HIGHEST
```
- `/SC DAILY` 매일, `/ST 08:55` 시작 (5분 일찍 진입), `/RI 30` 30분 간격, `/DU 14:35` 14시간 35분 동안 (총 30회/일, 마지막 23:25)
- **08:55 시작 이유:** 매주 수요일 09:00 정각에 sinsido/muuido/songivalley 슬롯이 풀리는데, 정시 발화 → 브라우저 콜드스타트 → 로그인 → 캘린더 안정화에 ~10초 소요. 5분 일찍 시작하면 09:00 정각엔 이미 로그인+1회차 끝나고 다음 사이클(09:25) 또는 정각 직후 슬롯 진입 가능
- `wscript.exe` 호출이라 cmd 창 안 뜸 (백그라운드)

### Discord 알림 (`.env`에 `DISCORD_WEBHOOK` 설정 시)
- **즉시 알림** (성공 직후): `✅ 예약 성공 — 휴양림/객실/이용일/금액/만기/캡차 시도`
- **사이클 종료 알림** (성공 1건 이상일 때만): `📋 Hunt 사이클 종료 — N분 M초 / 예약 N건 / 스킵 M건` + 성공 목록
- 스킵·실패만 있는 사이클은 알림 안 보냄 (스팸 방지). 콘솔/`logs/hunt.log`에는 항상 기록
- 메시지 프리픽스: `[🌲 Forest·Hunt]` (HUNT 모드) 또는 `[🌲 Forest]`

---

## ⚙️ 환경 변수 (`.env`)

```
USER_ID="ljy9969"
USER_PW="dlwldus79!"
DISCORD_WEBHOOK=         # Discord 채널 웹훅 URL (Hunt 알림용)
HOLIDAY_API_KEY=         # data.go.kr 특일정보 (공휴일 후보 산정용)
DRY_RUN=true             # index.js 전용 — true면 실제 예약 안 함
TEST_MODE=false          # index.js 전용 — true면 14:00 대기 무시. DRY_RUN 강제 true (안전장치)
HEADLESS=false
TARGET_MONTH=
HUNT=                    # run-hunt.bat이 자동으로 true 세팅
```

---

## 📁 파일 구조

```
forest-auto/
├── README.md
├── package.json            playwright + dotenv + tesseract.js
├── .env / .env.example / .gitignore
│
├── index.js                메인 자동화 (수락휴 14:00 정각 — 미운영, Monthly 트랙용 보존)
├── rooms.js                수락휴 객실 우선순위 + DAY_PRIORITY + scoreCandidate
├── filters.js              applyMonthlyFilter (cascading) + waitCalendarStable
│                           PRESETS (활성 4 + 비활성 13 블록 주석) + SIDO_NAMES + presetLabel
├── eng.traineddata         Tesseract 영어 학습 데이터
│
├── state.json              월별 누적 (gitignore)
│
├── scripts/
│   ├── live-probe.js       라이브 구조 검증 — 트래픽/HTML dump
│   ├── live-reserve.js     활성 4개 batch 순회 + 예약 + Discord 알림 + 자동 종료
│   └── dump-rooms.js       각 휴양림 객실 라벨 dump (인실 구성 확인용)
│
├── run.bat / run.vbs       Monthly 트랙 진입점 (수락휴 14:00 정각용 — 미운영)
├── run-hunt.bat / run-hunt.vbs  Hunt 트랙 진입점 (HUNT=true)
│
├── logs/                   (gitignore)
│   ├── hunt.log
│   ├── live-reserve.log
│   ├── live-reserve-batch-result.json
│   ├── rooms-dump.json
│   └── ...
├── screenshots/            (gitignore) — reserved/ live-reserve/ probe/ errors/
└── .edge-profile/          Playwright persistent context (gitignore)
```

---

## 🚀 실행

### Hunt 사이클 단발 실행
```powershell
node scripts/live-reserve.js
```
- 활성 4개 휴양림 순회 (`1/4 ~ 4/4`)
- 각 휴양림에서 `targetCapacities` + 토/공휴일(다음날휴일) 슬롯 가장 점수 높은 것 1건 시도
- 가용 슬롯 0이면 즉시 `no-slot` 스킵
- 결과: `logs/live-reserve-batch-result.json`
- 5초 후 자동 종료

### 객실 인실 구성 확인 (디버그)
```powershell
node scripts/dump-rooms.js
```
- 활성 4개 휴양림의 좌측 객실 라벨만 dump
- 결과: `logs/rooms-dump.json` (인실별 카운트 포함)

### Monthly 트랙 (수락휴 14:00 정각 — 미운영)
```powershell
node index.js
```

---

## ✅ 검증 완료

- [x] 로그인 + 월별현황 cascading 5필터 자동 채우기
- [x] 캘린더 ajax 안정화 + 작은 휴양림 임계값 완화
- [x] 좌측 list_left li ↔ 우측 #dayListTbody tr 인덱스 매칭
- [x] `a.rsrvtSelectBtn[data-no][data-no-1]` 셀 클릭 (4단계 fallback)
- [x] 박수 선택 팝업 자동 "확인"
- [x] CAPTCHA 다중 PSM 병렬 OCR + 다수결 (평균 1~3 OCR 통과)
- [x] 사이트 자동 캡차 새로고침 활용
- [x] 예약완료/결제대기내역 도달 감지 (h2 + URL 동시 + 2차 검증)
- [x] dialog 분기 (confirm vs alert)
- [x] `.stay_result_border` 박스 정밀 파싱
- [x] 활성 4개 휴양림 batch 순회 + 진행 카운터 + 최종 요약 JSON
- [x] 휴양림별 정기휴무 (`regularClosed(date, ctx)`)
- [x] 일요일 공휴일+대체공휴일 처리
- [x] `targetCapacities` 기반 동적 객실 패턴 (휴양림별 다름)
- [x] 첫 번째 인실 +20점 우선 (suraksan에서 2인실 우선)
- [x] Discord 웹훅 알림 (즉시 + 사이클 종료)
- [x] 1920×1200 풀스크린 + 5초 자동 종료
- [x] Hunt 트랙 작업 스케줄러 (매일 08:55~23:25 30분 간격, 09시 정각 오픈 5분 전 진입)
- [x] Monthly 트랙 작업 스케줄러 (매월 10일 13:55 발화 → 수락휴 14:00 정각 진입)
- [x] `run.bat`에 DRY_RUN=false/TEST_MODE=false 강제 set (실제 예약 보장)
- [x] 14:00 정밀 폴링 실전 검증 (정각 오차 ±15ms, 마일스톤 60s/30s/10s/5s/1s/500ms/100ms 단계 폴링 확인)
- [x] 대체공휴일 보정 (API가 안 주는 일요일 공휴일 다음날 월요일 자동 추가 — 5/24·5/25 케이스)
- [x] `.edge-profile` lock 자동 정리 (이전 비정상 종료 대응)
- [x] `safeGoto` 백오프 재시도 (RST 시 2s/5s/12s 재시도 + reload fallback)
- [x] 캘린더 0행 진단 로그 (셀 상태 분포 — 매진/미오픈/타이밍 분리)
- [x] **state.json 통합 (Hunt 트랙)** — `huntReservations`에 `(presetName, dataNo, ymdNum)` 기록, 다음 사이클에서 동일 슬롯 자동 제외 (`all-already-reserved` 사유)
- [x] **Monthly + Hunt 발화 충돌 방지** — Hunt 사이클이 Monthly 발화 윈도우(매월 `suraksan.openCron.day`일 ±10~30분)에 들어가면 즉시 종료, lock 충돌·사이트 중복 접근 차단

## 🎯 Monthly 트랙 (수락휴 14:00 정각)

매월 10일 13:55 발화 → `index.js`가 14:00 정각까지 정밀 폴링 후 `suraksan` 일반예약 슬롯 사냥.

### 흐름
```
run.vbs (cmd 창 숨김)
   ↓
run.bat (DRY_RUN=false, TEST_MODE=false 강제 — .env 무관)
   ↓
node index.js
   ↓
로그인 + 시간 동기화 + 공휴일 fetch + 후보 산출
   ↓
14:00:00.000 정각 폴링 (-500ms부터 10ms 간격)
   ↓
월별현황 새로고침 → 우선순위 슬롯(rooms.js) 시도 → state.json 기록 → Discord 알림
```

### 작업 스케줄러 등록 (관리자 PowerShell)
```powershell
schtasks /Delete /TN "ForestTrip_Monthly" /F 2>$null
schtasks /Create /TN "ForestTrip_Monthly" `
  /TR "wscript.exe D:\source\JEON2\forest-auto\run.vbs" `
  /SC MONTHLY /D 10 /ST 13:55 /F /RL HIGHEST
```
- `/SC MONTHLY /D 10` 매월 10일, `/ST 13:55` 13:55 발화 (14:00 5분 전 워밍업)
- `run.bat` 안에서 **DRY_RUN=false / TEST_MODE=false 강제 set** — `.env`에 어떤 값이 있어도 실제 예약 진행
- 로그: `logs/monthly.log`

### Hunt 트랙과의 충돌 — 자동 양보
- 매월 10일 13:55 Monthly 발화 → 14:00 정각 진입
- 같은 날 13:55 / 14:25 Hunt 사이클이 발화하면 — **Hunt가 Monthly 윈도우(`suraksan.openCron.day` 일 ±10~30분)를 감지하고 즉시 종료**
- live-reserve.js 진입부에서 `now.getDate() === monthlyCron.day && minsFromOpen ∈ [-10, +30]`이면 `ctx.close()` 후 return
- lock 충돌·사이트 중복 접근 자동 차단 → Monthly 정각 진입 보장

---

## 🛠 미구현 / 추후 개선

- [ ] 안면도/원산도 사전공지 일시 자동 인지 (현재 `openCron=null` — 비활성 휴양림이라 우선순위 낮음)
- [ ] 비활성 13개 휴양림 운영 정책 검증 (재활성화 시)
