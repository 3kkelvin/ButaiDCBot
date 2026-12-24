import { AnyThreadChannel, Client, Events } from 'discord.js';
import { discordEventHandler } from '../utils/discordEventHandler';
import { electionService } from '../services/electionService';

/**
 * 處理 ThreadUpdate 事件 (論壇貼文標籤異動時自動補登選舉候選人)
 *
 * @param oldThread 更新前的討論串實例
 * @param newThread 更新後的討論串實例
 */
export async function handleThreadUpdate(oldThread: AnyThreadChannel, newThread: AnyThreadChannel): Promise<void> {
  await electionService.processUpdatedCandidateThread(oldThread, newThread);
}

/**
 * 註冊常駐 ThreadUpdate 事件監聽控制器
 *
 * @param client Discord 客戶端實例
 */
export const setupThreadUpdateController = (client: Client) => {
  client.on(
    Events.ThreadUpdate,
    discordEventHandler('ThreadUpdate', async (oldThread, newThread) => {
      await handleThreadUpdate(oldThread, newThread);
    })
  );
};
