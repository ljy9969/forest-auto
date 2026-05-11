// hunt.log을 today/yesterday(KST) 라인만 유지하도록 정리
// run-hunt.bat에서 'node scripts\live-reserve.js >> hunt.log' 시작 직전에 호출
//   live-reserve.js 안에서 호출하면 cmd >>가 파일을 점유 중이라 EBUSY 발생
//
// 풀스탬프 라인 [YY-MM-DD(요일) HH:MM:SS] 기준으로 날짜 컨텍스트 추적 → 컨텍스트가 D-1 이전인 라인 모두 삭제
const fs = require('fs');
const path = require('path');

const logFile = path.join(__dirname, '..', 'logs', 'hunt.log');
if (!fs.existsSync(logFile)) process.exit(0);

const z = (n) => String(n).padStart(2, '0');
const kst = new Date(Date.now() + 9 * 3600_000);
const ymdOf = (k) => `${z(k.getUTCFullYear()%100)}-${z(k.getUTCMonth()+1)}-${z(k.getUTCDate())}`;
const today = ymdOf(kst);
const yest  = ymdOf(new Date(kst.getTime() - 86400_000));
const keep = new Set([today, yest]);
const fullTsRe = /^\[(\d{2}-\d{2}-\d{2})\([일월화수목금토]\)\s+\d{2}:\d{2}:\d{2}\]/;

let raw;
try { raw = fs.readFileSync(logFile, 'utf-8'); }
catch (e) { process.exit(0); }   // 파일 잠겨있으면 침묵 (다음 사이클이 처리)

const lines = raw.split('\n');
const out = [];
let curDate = null;
let removed = 0;
for (const line of lines) {
    const m = line.match(fullTsRe);
    if (m) curDate = m[1];
    if (curDate && !keep.has(curDate)) { removed++; continue; }
    out.push(line);
}
if (removed === 0) process.exit(0);   // 변경 없으면 쓰기 생략

try { fs.writeFileSync(logFile, out.join('\n')); }
catch (e) { process.exit(0); }   // 잠겨있으면 침묵
