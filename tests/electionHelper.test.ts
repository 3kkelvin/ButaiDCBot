import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmbedSafeContent,
  buildProgressBar,
  chunkLines,
  fisherYatesShuffle,
  mergePagedBallot,
  parseUtc8Timestamp,
  resolveElectionWinners,
  tallyVotes,
  toChineseNumber,
} from '../src/utils/electionHelper';
import { IElectionCandidate, IElectionConfig, IElectionInstanceState } from '../src/models/election/electionDTO';

/**
 * 建立測試用選舉配置物件
 *
 * @param voting 每位選民最多可投人數
 * @returns 模擬選舉配置
 */
function createDummyConfig(voting: number = 1): IElectionConfig {
  return {
    guildId: 'guild-1',
    electionName: '測試選舉',
    electionRoleId: 'role-win',
    pollRoleId: 'role-vote',
    voting,
    electionChannelId: 'forum-1',
    startTime: '20:00',
    electionDurationDays: 3,
    pollTime: '20:00',
    pollDurationHours: 24,
    manageRoleIds: ['role-mgr'],
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

/**
 * 建立測試用候選人實體
 *
 * @param num 候選人編號
 * @param withdrawn 是否已撤銷登記
 * @returns 模擬候選人資料
 */
function createCandidate(num: number, withdrawn: boolean = false): IElectionCandidate {
  return {
    candidateNumber: num,
    userId: `user-${num}`,
    username: `user${num}`,
    displayName: `User ${num}`,
    threadId: `thread-${num}`,
    threadUrl: `https://discord.com/channels/g/t/${num}`,
    withdrawn,
  };
}

test('toChineseNumber 支援 1~99 正確轉換', () => {
  assert.equal(toChineseNumber(1), '一');
  assert.equal(toChineseNumber(10), '十');
  assert.equal(toChineseNumber(12), '十二');
  assert.equal(toChineseNumber(20), '二十');
  assert.equal(toChineseNumber(35), '三十五');
});

test('parseUtc8Timestamp 正確轉換東八區時間戳與天數位移', () => {
  const ts = parseUtc8Timestamp('2026-12-10', '20:00', 0);
  // 2026-12-10 20:00:00 UTC+8 = 2026-12-10 12:00:00 UTC
  assert.equal(ts, Date.UTC(2026, 11, 10, 12, 0, 0));

  const plusThreeDays = parseUtc8Timestamp('2026-12-10', '20:00', 3);
  assert.equal(plusThreeDays, Date.UTC(2026, 11, 13, 12, 0, 0));

  assert.throws(() => parseUtc8Timestamp('2026-02-30', '20:00'), /無效的日期/);
  assert.throws(() => parseUtc8Timestamp('2026-12-10', '25:00'), /時間格式錯誤/);
});

test('buildProgressBar 標準四捨五入計算 10 格綠黑方塊', () => {
  assert.deepEqual(buildProgressBar(0, 0), { pct: 0, bar: '⬛⬛⬛⬛⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(4, 100), { pct: 4, bar: '⬛⬛⬛⬛⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(5, 100), { pct: 5, bar: '🟩⬛⬛⬛⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(12, 30), { pct: 40, bar: '🟩🟩🟩🟩⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(8, 30), { pct: 27, bar: '🟩🟩🟩⬛⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(10, 30), { pct: 33, bar: '🟩🟩🟩⬛⬛⬛⬛⬛⬛⬛' });
  assert.deepEqual(buildProgressBar(11, 22), { pct: 50, bar: '🟩🟩🟩🟩🟩⬛⬛⬛⬛⬛' });
});

test('tallyVotes 正確排除已退選候選人並計算總票數', () => {
  const instance: IElectionInstanceState = {
    config: createDummyConfig(2),
    phase: 'voting',
    registrationStartAtMs: 0,
    pollStartAtMs: 0,
    pollEndAtMs: 0,
    candidates: [createCandidate(1), createCandidate(2, true), createCandidate(3)],
    remindedThreadIds: [],
    votes: {
      v1: [1, 3],
      v2: [1, 2], // 2 號已退選，不應計入
    },
  };

  const result = tallyVotes(instance);
  assert.equal(result.activeCandidates.length, 2);
  assert.equal(result.counts.get(1), 2);
  assert.equal(result.counts.get(2), undefined);
  assert.equal(result.counts.get(3), 1);
  assert.equal(result.totalVotes, 3);
});

test('resolveElectionWinners 單選與多選平票邊界測試', () => {
  const c1 = createCandidate(1);
  const c2 = createCandidate(2);
  const c3 = createCandidate(3);

  // 情境 A：單席無平票
  const countsA = new Map([
    [1, 10],
    [2, 5],
    [3, 3],
  ]);
  const resA = resolveElectionWinners([c1, c2, c3], countsA, 1);
  assert.deepEqual(
    resA.confirmedWinners.map((c) => c.candidateNumber),
    [1]
  );
  assert.equal(resA.tiedCandidates.length, 0);

  // 情境 B：單席 1、2 號同分平票
  const countsB = new Map([
    [1, 8],
    [2, 8],
    [3, 2],
  ]);
  const resB = resolveElectionWinners([c1, c2, c3], countsB, 1);
  assert.equal(resB.confirmedWinners.length, 0);
  assert.deepEqual(
    resB.tiedCandidates.map((c) => c.candidateNumber),
    [1, 2]
  );
  assert.equal(resB.remainingSeats, 1);

  // 情境 C：2 席，第 1 穩贏、第 2 與第 3 平票
  const countsC = new Map([
    [1, 15],
    [2, 6],
    [3, 6],
  ]);
  const resC = resolveElectionWinners([c1, c2, c3], countsC, 2);
  assert.deepEqual(
    resC.confirmedWinners.map((c) => c.candidateNumber),
    [1]
  );
  assert.deepEqual(
    resC.tiedCandidates.map((c) => c.candidateNumber),
    [2, 3]
  );
  assert.equal(resC.remainingSeats, 1);

  // 情境 D：全員 0 票時觸發平票抽籤
  const countsD = new Map([
    [1, 0],
    [2, 0],
  ]);
  const resD = resolveElectionWinners([c1, c2], countsD, 1);
  assert.equal(resD.tiedCandidates.length, 2);
  assert.equal(resD.remainingSeats, 1);
});

test('fisherYatesShuffle 保留所有元素且不重複遺漏', () => {
  const input = [1, 2, 3, 4, 5, 6];
  const output = fisherYatesShuffle(input);
  assert.equal(output.length, input.length);
  assert.deepEqual([...output].sort((a, b) => a - b), input);
});

test('chunkLines 與 buildEmbedSafeContent 超長字元安全分段', () => {
  const longLines = Array.from({ length: 60 }, (_, i) => `第${i + 1}行候選人資料 ${'x'.repeat(100)}`);
  const chunks = chunkLines(longLines, 1900);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 1900);
  }

  const embedContent = buildEmbedSafeContent(['標頭'], longLines, ['頁尾規則']);
  assert.ok(embedContent.description.length <= 4096);
  assert.ok(embedContent.extraFields.length > 0);
  for (const field of embedContent.extraFields) {
    assert.ok(field.value.length <= 1024);
  }
});

test('mergePagedBallot 支援超過 25 位候選人跨分頁合併與上限檢核', () => {
  const page1Nums = Array.from({ length: 25 }, (_, i) => i + 1);
  const page2Nums = [26, 27, 28];

  // 先於第 1 頁選 2 號，再於第 2 頁選 27 號 (maxVoting = 2) -> 應合併為 [2, 27]
  const afterPage2 = mergePagedBallot([2], page2Nums, [27], 2);
  assert.deepEqual(afterPage2, [2, 27]);

  // 於第 1 頁改選 5 號 -> 應保留第 2 頁的 27 號，成為 [27, 5]
  const afterPage1Update = mergePagedBallot(afterPage2, page1Nums, [5], 2);
  assert.deepEqual(afterPage1Update, [27, 5]);

  // 跨頁累計超過上限 (maxVoting = 2) 應拋錯提示
  assert.throws(() => mergePagedBallot([2], page2Nums, [26, 27], 2), /已超過本場選舉上限/);
});
