import { ButtonInteraction, Client, Events } from 'discord.js';
import { commandsMap } from '../utils/commands';
import { DiscordLogger } from '../utils/discordLogger';
import { discordEventHandler } from '../utils/discordEventHandler';
import { welcomeService } from '../services/welcomeService';
import { ticketService } from '../services/ticketService';
import { electionService } from '../services/electionService';

/**
 * 分發按鈕交互請求至對應的業務服務層
 */
async function handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
  const customId = interaction.customId;

  // 1. 歡迎新成員打招呼按鈕
  if (customId.startsWith('welcome_greet_')) {
    await welcomeService.handleGreetButton(interaction);
    return;
  }

  // 2. 申請工單按鈕
  if (customId.startsWith('ticket_apply_')) {
    await ticketService.handleApplyButton(interaction);
    return;
  }

  // 3. 關閉工單按鈕
  if (customId.startsWith('ticket_close_')) {
    await ticketService.handleCloseButton(interaction);
    return;
  }

  // 4. 選舉發起精靈按鈕
  if (customId.startsWith('election_wiz_')) {
    await electionService.handleWizardButton(interaction);
    return;
  }

  // 5. 選舉候選人撤銷登記按鈕
  if (customId.startsWith('election_withdraw:')) {
    await electionService.handleWithdrawButton(interaction);
    return;
  }

  // 6. 選舉平票同意抽籤按鈕
  if (customId === 'election_draw_agree') {
    await electionService.handleDrawAgreeButton(interaction);
    return;
  }

  // 7. 選舉撤銷投票按鈕
  if (customId === 'election_vote_clear') {
    await electionService.handleVoteClearButton(interaction);
    return;
  }

  // 8. 選舉歸檔投票列表查看與翻頁按鈕
  if (customId === 'election_voters_view' || customId.startsWith('election_voters_page:')) {
    await electionService.handleArchiveVotersButton(interaction);
    return;
  }

  console.warn(`[InteractionController] 未知的按鈕交互 ID: ${customId}`);
}

/**
 * 監聽並處置 Discord 互動指令事件 (Events.InteractionCreate)
 * 負責將 Slash 指令與按鈕組件分發給對應的指令與業務模組
 */
export const setupInteractionController = (client: Client) => {
  client.on(
    Events.InteractionCreate,
    discordEventHandler('InteractionCreate', async (interaction) => {
      // 處理 Autocomplete 事件
      if (interaction.isAutocomplete()) {
        const command = commandsMap.get(interaction.commandName);
        if (command && typeof command.autocomplete === 'function') {
          await command.autocomplete(interaction);
        }
        return;
      }

      // 1. 處理按鈕組件交互
      if (interaction.isButton()) {
        await handleButtonInteraction(interaction);
        return;
      }

      // 1.5 處理 Modal 表單提交交互
      if (interaction.isModalSubmit()) {
        if (interaction.customId.startsWith('election_wiz_m')) {
          await electionService.handleWizardModalSubmit(interaction);
        }
        return;
      }

      // 1.6 處理身分組多選選單交互
      if (interaction.isRoleSelectMenu()) {
        if (interaction.customId.startsWith('election_wiz_ping:')) {
          await electionService.handleWizardRoleSelect(interaction);
        }
        return;
      }

      // 1.7 處理字串選單交互 (匿名投票)
      if (interaction.isStringSelectMenu()) {
        if (interaction.customId.startsWith('election_vote')) {
          await electionService.handleVoteSelectMenu(interaction);
        }
        return;
      }

      // 2. 處理斜線指令
      if (!interaction.isChatInputCommand()) return;

      const command = commandsMap.get(interaction.commandName);
      if (!command) {
        console.error(`[InteractionController] 找不到對應的指令處理器: ${interaction.commandName}`);
        return;
      }

      // 3. 指令審計普通 Log (支援 skipAuditLog 特性過濾)
      if (!command.skipAuditLog) {
        let fullCommandName = interaction.commandName;
        try {
          const subcommand = interaction.options.getSubcommand(false);
          if (subcommand) {
            fullCommandName = `${interaction.commandName} ${subcommand}`;
          }
        } catch (e) {
          // 忽略無子指令的解析例外
        }

        DiscordLogger.sendInfoLog({
          title: '[指令使用紀錄]',
          message: `**${interaction.user.tag}** 使用了指令`,
          commandName: fullCommandName,
          userId: interaction.user.id,
          timestamp: new Date().toISOString(),
          environment: process.env.NODE_ENV || 'local',
        }).catch((logErr) => {
          console.error('[InteractionController] 發送指令審計日誌失敗：', logErr.message);
        });
      }

      // 4. 執行指令邏輯，錯誤將由 discordEventHandler 外層全自動捕獲並報警/回覆
      await command.execute(interaction);
    })
  );
};
