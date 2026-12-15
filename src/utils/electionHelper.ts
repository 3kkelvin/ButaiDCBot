import { randomInt } from 'crypto';
import { AppError } from './appError';
import {
  IElectionCandidate,
  IElectionInstanceState,
  IElectionVoteTallyResult,
  IElectionWinnerResolution,
} from '../models/election/electionDTO';

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/**
 * 將阿拉伯數字轉換為中文數字 (支援 1 ~ 99)
 *
 * @param num 正整數
 */
export function toChineseNumber(num: number): string {
  if (num <= 0) return String(num);
  if (num < 10) return CHINESE_DIGITS[num];
  if (num === 10) return '十';
  if (num < 20) return `十${CHINESE_DIGITS[num % 10]}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${CHINESE_DIGITS[tens]}十${ones > 0 ? CHINESE_DIGITS[ones] : ''}`;
  }
  return String(num);
}

/**
 * 解析東八區 (UTC+8) 日期與時間為毫秒時間戳
 *
 * @param dayStr 日期字串 (YYYY-MM-DD)
 * @param timeStr 時間字串 (HH:mm)
 * @param offsetDays 額外增加的天數
 */
export function parseUtc8Timestamp(dayStr: string, timeStr: string, offsetDays: number = 0): number {
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr.trim());
  const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeStr.trim());

  if (!dayMatch) {
    throw new AppError('日期格式錯誤，請使用 YYYY-MM-DD（例如 2026-12-10）！', 400);
  }
  if (!timeMatch) {
    throw new AppError('時間格式錯誤，請使用東八區 24 小時制 HH:mm（例如 20:00）！', 400);
  }

  const month = Number(dayMatch[2]);
  const day = Number(dayMatch[3]);
  const baseIso = `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}T${timeMatch[1]}:${timeMatch[2]}:00+08:00`;
  const baseMs = Date.parse(baseIso);
  if (Number.isNaN(baseMs)) {
    throw new AppError('無效的日期或時間！', 400);
  }

  // 檢核是否存在月底溢位 (如 2026-02-30)
  const utc8Check = new Date(baseMs + 8 * 60 * 60 * 1000);
  if (utc8Check.getUTCMonth() + 1 !== month || utc8Check.getUTCDate() !== day) {
    throw new AppError('無效的日期（請確認月份與日期是否合法）！', 400);
  }

  return baseMs + offsetDays * 24 * 60 * 60 * 1000;
}

/**
 * 計算 10 格投票進度條 (標準四捨五入：0~4% 為 0 格，5~14% 為 1 格...)
 *
 * @param votes 該候選人得票數
 * @param totalVotes 總票數
 */
export function buildProgressBar(votes: number, totalVotes: number): { pct: number; bar: string } {
  const pct = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0;
  const greenCount = Math.max(0, Math.min(10, Math.round(pct / 10)));
  const bar = `${'🟩'.repeat(greenCount)}${'⬛'.repeat(10 - greenCount)}`;
  return { pct, bar };
}

/**
 * 統計單一選舉所有有效候選人的得票數
 *
 * @param instance 選舉實例狀態
 */
export function tallyVotes(instance: IElectionInstanceState): IElectionVoteTallyResult {
  const activeCandidates = instance.candidates.filter((c) => !c.withdrawn);
  const counts = new Map<number, number>();
  for (const c of activeCandidates) {
    counts.set(c.candidateNumber, 0);
  }

  let totalVotes = 0;
  for (const selectedNums of Object.values(instance.votes)) {
    for (const num of selectedNums) {
      if (counts.has(num)) {
        counts.set(num, (counts.get(num) || 0) + 1);
        totalVotes++;
      }
    }
  }

  return { activeCandidates, counts, totalVotes };
}

/**
 * 依據得票統計與席次上限，解析確定勝選者與平票候選人邊界
 *
 * @param activeCandidates 有效候選人清單
 * @param counts 得票統計 Map
 * @param maxSeats 最大勝選席次 (voting)
 */
export function resolveElectionWinners(
  activeCandidates: IElectionCandidate[],
  counts: Map<number, number>,
  maxSeats: number
): IElectionWinnerResolution {
  if (activeCandidates.length === 0) {
    return {
      confirmedWinners: [],
      tiedCandidates: [],
      remainingSeats: 0,
      cutoffVotes: 0,
    };
  }

  const seats = Math.min(Math.max(1, maxSeats), activeCandidates.length);
  const sorted = [...activeCandidates].sort(
    (a, b) => (counts.get(b.candidateNumber) || 0) - (counts.get(a.candidateNumber) || 0)
  );

  const cutoffVotes = counts.get(sorted[seats - 1].candidateNumber) || 0;
  const strictlyAbove = sorted.filter((c) => (counts.get(c.candidateNumber) || 0) > cutoffVotes);
  const atCutoff = sorted.filter((c) => (counts.get(c.candidateNumber) || 0) === cutoffVotes);
  const remainingSeats = seats - strictlyAbove.length;

  if (atCutoff.length > remainingSeats) {
    return {
      confirmedWinners: strictlyAbove,
      tiedCandidates: atCutoff,
      remainingSeats,
      cutoffVotes,
    };
  }

  return {
    confirmedWinners: [...strictlyAbove, ...atCutoff],
    tiedCandidates: [],
    remainingSeats: 0,
    cutoffVotes,
  };
}

/**
 * 密碼學等級無偏 Fisher-Yates 洗牌演算法 (採用 crypto.randomInt)
 *
 * @param items 欲洗牌的原始陣列
 */
export function fisherYatesShuffle<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const temp = result[i];
    result[i] = result[j];
    result[j] = temp;
  }
  return result;
}

/**
 * 將多行文字依據 Discord 單則訊息長度上限進行安全分段
 *
 * @param lines 欲組裝的文字行陣列
 * @param maxLength 單段最大字元數 (預設 1900，安全低於 Discord 2000 字元上限)
 */
export function chunkLines(lines: string[], maxLength: number = 1900): string[] {
  if (lines.length === 0) return [];
  const chunks: string[] = [];
  let current = '';

  for (const rawLine of lines) {
    const line = rawLine.length > maxLength ? rawLine.slice(0, maxLength - 3) + '...' : rawLine;
    const next = current ? `${current}\n${line}` : line;
    if (next.length > maxLength) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * 組裝符合 Discord Embed 4096 字元限制的描述與溢出欄位 (Fields)
 *
 * @param headerLines 開頭標頭文字行
 * @param bodyLines 候選人明細文字行
 * @param footerLines 結尾規則說明行
 */
export function buildEmbedSafeContent(
  headerLines: string[],
  bodyLines: string[],
  footerLines: string[]
): { description: string; extraFields: Array<{ name: string; value: string }> } {
  const fullText = [...headerLines, ...bodyLines, ...(footerLines.length > 0 ? ['', ...footerLines] : [])].join('\n');
  if (fullText.length <= 3900) {
    return { description: fullText, extraFields: [] };
  }

  const descParts = [...headerLines];
  const overflowLines: string[] = [];
  let currentLen = descParts.join('\n').length;
  const reservedFooterLen = footerLines.join('\n').length + 20;

  for (const line of bodyLines) {
    if (currentLen + line.length + 1 + reservedFooterLen <= 3800 && overflowLines.length === 0) {
      descParts.push(line);
      currentLen += line.length + 1;
    } else {
      overflowLines.push(line);
    }
  }

  if (footerLines.length > 0 && overflowLines.length === 0) {
    descParts.push('', ...footerLines);
  }

  const extraFields: Array<{ name: string; value: string }> = [];
  if (overflowLines.length > 0) {
    const fieldChunks = chunkLines(overflowLines, 1000);
    fieldChunks.forEach((chunk, idx) => {
      extraFields.push({
        name: idx === 0 ? '其餘候選人名單' : `其餘候選人名單 (續 ${idx + 1})`,
        value: chunk,
      });
    });

    if (footerLines.length > 0) {
      extraFields.push({
        name: '投票規則',
        value: chunkLines(footerLines, 1000)[0] || '',
      });
    }
  }

  return {
    description: descParts.join('\n').slice(0, 4096),
    extraFields: extraFields.slice(0, 25),
  };
}

/**
 * 合併跨分頁投票選擇 (當候選人超過 25 位時保留其他分頁已選候選人並驗證總票數上限)
 *
 * @param existingVotes 選民目前既有已投候選人編號清單
 * @param currentPageCandidateNumbers 當前分頁包含的有效候選人編號清單
 * @param pickedNumbers 本次於當前分頁新選擇的候選人編號清單
 * @param maxVoting 每位選民最多可投人數
 * @returns 合併並去重後的最新選票清單
 */
export function mergePagedBallot(
  existingVotes: readonly number[],
  currentPageCandidateNumbers: readonly number[],
  pickedNumbers: readonly number[],
  maxVoting: number
): number[] {
  const currentPageSet = new Set(currentPageCandidateNumbers);
  const retainedFromOtherPages = existingVotes.filter((num) => !currentPageSet.has(num));
  const merged = Array.from(new Set([...retainedFromOtherPages, ...pickedNumbers]));

  if (merged.length > maxVoting) {
    throw new AppError(
      `您跨區累計選擇了 ${merged.length} 位候選人，已超過本場選舉上限（${maxVoting} 位）！請先點擊「无（撤销投票）」清空後重選，或減少勾選人數。`,
      400
    );
  }

  return merged;
}

/**
 * 組裝每位候選人的投票人清單分頁內容 (供歸檔貼文「查看投票列表」按鈕翻頁顯示)
 *
 * @param activeCandidates 有效未退選候選人清單
 * @param votes 選票紀錄 (key: voterUserId, value: candidateNumbers[])
 * @param maxPageChars 單頁最大字元數 (預設 1500，安全低於 Embed 4096 字元上限)
 * @returns 分頁文字陣列
 */
export function buildVoterListPages(
  activeCandidates: readonly IElectionCandidate[],
  votes: Record<string, number[]>,
  maxPageChars: number = 1500
): string[] {
  if (activeCandidates.length === 0) {
    return ['（暂无有效参选人）'];
  }

  const sortedCandidates = [...activeCandidates].sort((a, b) => a.candidateNumber - b.candidateNumber);
  const votersByCandidate = new Map<number, string[]>();
  for (const c of sortedCandidates) {
    votersByCandidate.set(c.candidateNumber, []);
  }

  for (const [voterId, selectedNums] of Object.entries(votes)) {
    for (const num of selectedNums) {
      const list = votersByCandidate.get(num);
      if (list) {
        list.push(voterId);
      }
    }
  }

  const lines: string[] = [];
  for (const c of sortedCandidates) {
    const label = `${toChineseNumber(c.candidateNumber)}号参选人`;
    const voters = votersByCandidate.get(c.candidateNumber) || [];
    if (voters.length === 0) {
      lines.push(`${label}：无`);
      continue;
    }

    let currentLine = `${label}：`;
    for (const voterId of voters) {
      const mention = `<@${voterId}>`;
      const sep = currentLine.endsWith('：') ? '' : '，';
      if (currentLine.length + sep.length + mention.length > maxPageChars) {
        lines.push(currentLine);
        currentLine = `${label}（续）：${mention}`;
      } else {
        currentLine += sep + mention;
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return chunkLines(lines, maxPageChars);
}
