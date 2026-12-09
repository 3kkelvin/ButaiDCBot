import {
  ActionRowBuilder,
  AnyThreadChannel,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  ForumChannel,
  Guild,
  Interaction,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  RoleSelectMenuInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextBasedChannel,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { electionRepository } from '../repositories/electionRepository';
import { discordRepository } from '../repositories/discordRepository';
import lockService from './lockService';
import { RedisKeys } from '../utils/redisKeys';
import { AppError } from '../utils/appError';
import { PermissionGuard } from '../utils/permissionGuard';
import { BaseResponse } from '../utils/baseResponse';
import { DynamicTimerManager } from '../utils/dynamicTimerManager';
import {
  IElectionCandidate,
  IElectionConfig,
  IElectionFileSetupDTO,
  IElectionInstanceState,
  IElectionProject,
  IElectionSetupDTO,
  IElectionWizardSession,
} from '../models/election/electionDTO';

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/**
 * 選舉自動化系統業務邏輯層 (BLL)
 */
export class ElectionService {
  /**
   * 將阿拉伯數字轉換為中文數字 (支援 1 ~ 99)
   *
   * @param num 正整數
   */
  private toChineseNumber(num: number): string {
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
   * 驗證使用者是否具備選舉管理身分組 (manage_role) 或管理員權限
   *
   * @param interaction Discord 互動事件
   * @param manageRoleIds 允許管理的身分組 ID 清單
   */
  private assertCanManageElection(interaction: Interaction, manageRoleIds: string[]): void {
    const isAdmin = Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
    if (isAdmin || PermissionGuard.hasRole(interaction, manageRoleIds)) {
      return;
    }
    throw new AppError('權限不足：僅限指定的選舉管理身分組 (manage_role) 或管理員可執行此操作！', 403);
  }

  /**
   * 解析東八區 (UTC+8) 日期與時間為毫秒時間戳
   *
   * @param dayStr 日期字串 (YYYY-MM-DD)
   * @param timeStr 時間字串 (HH:mm)
   * @param offsetDays 額外增加的天數
   */
  private parseUtc8Timestamp(dayStr: string, timeStr: string, offsetDays: number = 0): number {
    const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr.trim());
    const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeStr.trim());

    if (!dayMatch) {
      throw new AppError('日期格式錯誤，請使用 YYYY-MM-DD（例如 2026-12-10）！', 400);
    }
    if (!timeMatch) {
      throw new AppError('時間格式錯誤，請使用東八區 24 小時制 HH:mm（例如 20:00）！', 400);
    }

    const baseIso = `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}T${timeMatch[1]}:${timeMatch[2]}:00+08:00`;
    const baseMs = Date.parse(baseIso);
    if (Number.isNaN(baseMs)) {
      throw new AppError('無效的日期或時間！', 400);
    }

    return baseMs + offsetDays * 24 * 60 * 60 * 1000;
  }

  /**
   * 確保論壇頻道具備指定關鍵字的標籤，若不存在則自動建立
   *
   * @param forumChannel 目標論壇頻道
   * @param keywords 匹配關鍵字陣列
   * @param defaultTagName 找不到時建立的預設標籤名稱
   * @returns 匹配或新建之標籤 ID
   */
  private async ensureForumTag(forumChannel: ForumChannel, keywords: string[], defaultTagName: string): Promise<string | null> {
    const existing = forumChannel.availableTags.find((tag) => keywords.some((kw) => tag.name.includes(kw)));
    if (existing) {
      return existing.id;
    }

    try {
      const updated = await forumChannel.setAvailableTags([...forumChannel.availableTags, { name: defaultTagName.slice(0, 20) }]);
      const created = updated.availableTags.find((tag) => keywords.some((kw) => tag.name.includes(kw)));
      return created?.id || null;
    } catch (err: any) {
      console.warn(`[ElectionService] 自動建立論壇標籤 "${defaultTagName}" 失敗:`, err.message);
      return null;
    }
  }

  /**
   * 更新論壇頻道名稱中的狀態標記 (【已结束】/【登记中】/【投票中】)
   *
   * @param forumChannel 目標論壇頻道
   * @param targetStatus 目標狀態字串
   */
  private async syncForumChannelStatusTag(
    forumChannel: ForumChannel,
    targetStatus: '【登记中】' | '【投票中】' | '【已结束】'
  ): Promise<void> {
    const statusRegex = /【(已结束|已結束|登记中|登記中|投票中)】/g;
    if (!statusRegex.test(forumChannel.name)) {
      return;
    }

    const nextName = forumChannel.name.replace(statusRegex, targetStatus);
    if (nextName !== forumChannel.name) {
      await forumChannel.setName(nextName).catch((err) => {
        console.warn(`[ElectionService] 更新頻道名稱狀態失敗 (${forumChannel.id}):`, err.message);
      });
    }
  }

  /**
   * 計算 10 格投票進度條 (標準四捨五入：0~4% 為 0 格，5~14% 為 1 格...)
   *
   * @param votes 該候選人得票數
   * @param totalVotes 總票數
   */
  private buildProgressBar(votes: number, totalVotes: number): { pct: number; bar: string } {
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
  private tallyVotes(instance: IElectionInstanceState): {
    activeCandidates: IElectionCandidate[];
    counts: Map<number, number>;
    totalVotes: number;
  } {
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
   * 計算某張文字頻道是否擁有合法權限發送訊息並取得頻道實例
   *
   * @param guild Discord 伺服器
   * @param channelId 頻道 ID
   */
  private async fetchTextChannel(guild: Guild, channelId: string): Promise<TextBasedChannel | null> {
    const ch = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
    if (ch && ch.isTextBased()) {
      return ch as TextBasedChannel;
    }
    return null;
  }

  /**
   * 取得論壇頻道實例
   *
   * @param guild Discord 伺服器
   * @param forumId 論壇頻道 ID
   */
  private async fetchForumChannel(guild: Guild, forumId: string): Promise<ForumChannel | null> {
    const ch = guild.channels.cache.get(forumId) || (await guild.channels.fetch(forumId).catch(() => null));
    if (ch && ch.type === ChannelType.GuildForum) {
      return ch as ForumChannel;
    }
    return null;
  }

  /**
   * /election 業務邏輯：建立/覆蓋或清除單一選舉模板設定
   *
   * @param dto 選舉配置參數
   * @param forumChannel 目標論壇頻道 (action 為 on 時提供)
   */
  public async setupElection(dto: IElectionSetupDTO, forumChannel?: ForumChannel | null): Promise<EmbedBuilder> {
    const trimmedName = dto.electionName.trim();
    if (!trimmedName) {
      throw new AppError('選舉名稱不可為空！', 400);
    }

    if (dto.action === 'off') {
      const existing = await electionRepository.getElectionConfig(dto.guildId, trimmedName);
      if (!existing) {
        throw new AppError(`找不到名為「${trimmedName}」的選舉配置！`, 404);
      }

      await electionRepository.deleteElectionConfig(dto.guildId, trimmedName);
      return new EmbedBuilder()
        .setTitle('選舉配置已清除')
        .setColor(0xe74c3c)
        .setDescription(`已單獨清除選舉 **${trimmedName}** 的配置，不影響同頻道內的其他選舉。`)
        .setTimestamp();
    }

    if (
      !dto.electionRoleId ||
      !dto.pollRoleId ||
      !dto.voting ||
      !dto.electionChannelId ||
      !dto.startTime ||
      !dto.electionDurationDays ||
      !dto.pollTime ||
      !dto.pollDurationHours
    ) {
      throw new AppError(
        '啟用/儲存選舉時必須填寫：election_role、poll_role、voting、election_channel、start_time、election_duration、poll_time 與 poll_duration！',
        400
      );
    }

    if (!forumChannel || forumChannel.type !== ChannelType.GuildForum) {
      throw new AppError('election_channel 必須為論壇頻道 (GuildForum)！', 400);
    }

    // 驗證東八區時間格式 (HH:mm)
    this.parseUtc8Timestamp('2026-01-01', dto.startTime);
    this.parseUtc8Timestamp('2026-01-01', dto.pollTime);

    const manageRoleIds = dto.manageRoleIds || [];
    if (manageRoleIds.length === 0) {
      throw new AppError('請至少指定一個選舉管理身分組 (manage_role)！', 400);
    }

    // 若指定了 election_tag，確保論壇頻道存在該標籤
    const cleanTag = dto.electionTag?.trim();
    if (cleanTag) {
      await this.ensureForumTag(forumChannel, [cleanTag], cleanTag);
    }

    const configEntity: IElectionConfig = {
      guildId: dto.guildId,
      electionName: trimmedName,
      electionRoleId: dto.electionRoleId,
      pollRoleId: dto.pollRoleId,
      voting: dto.voting,
      electionChannelId: dto.electionChannelId,
      startTime: dto.startTime.trim(),
      electionDurationDays: dto.electionDurationDays,
      pollTime: dto.pollTime.trim(),
      pollDurationHours: dto.pollDurationHours,
      manageRoleIds,
      electionTag: cleanTag || undefined,
      updatedAt: new Date().toISOString(),
    };

    await electionRepository.saveElectionConfig(configEntity);

    const embed = new EmbedBuilder()
      .setTitle('🗳️ 選舉配置已儲存')
      .setColor(0x00ffcc)
      .setDescription(`已儲存並獨立更新選舉 **${trimmedName}** 的配置。`)
      .addFields(
        { name: '選舉論壇頻道', value: `<#${configEntity.electionChannelId}>`, inline: true },
        { name: '勝選身分組', value: `<@&${configEntity.electionRoleId}>`, inline: true },
        { name: '投票/參選身分組', value: `<@&${configEntity.pollRoleId}>`, inline: true },
        { name: '可投人數 (voting)', value: `${configEntity.voting} 位`, inline: true },
        { name: '登記開始 (UTC+8)', value: configEntity.startTime, inline: true },
        { name: '登記時長', value: `${configEntity.electionDurationDays} 天`, inline: true },
        { name: '投票開始 (UTC+8)', value: configEntity.pollTime, inline: true },
        { name: '投票時長', value: `${configEntity.pollDurationHours} 小時`, inline: true },
        {
          name: '管理身分組',
          value: configEntity.manageRoleIds.map((id) => `<@&${id}>`).join(' '),
          inline: false,
        }
      );

    if (configEntity.electionTag) {
      embed.addFields({ name: '參選辨識標籤 (election_tag)', value: configEntity.electionTag, inline: true });
    }

    return embed.setTimestamp();
  }

  /**
   * /election_file 業務邏輯：設定或關閉選舉記錄歸檔論壇頻道
   *
   * @param interaction Discord 互動事件
   * @param dto 歸檔頻道設定參數
   * @param forumChannel 目標論壇頻道
   */
  public async setupElectionFile(
    interaction: Interaction,
    dto: IElectionFileSetupDTO,
    forumChannel?: ForumChannel | null
  ): Promise<EmbedBuilder> {
    // 權限檢查：僅 manage_role (任意已設定選舉之管理身分組) 或管理員可開啟
    const allConfigs = await electionRepository.getAllElectionConfigs(dto.guildId);
    const allManageRoles = Array.from(new Set(allConfigs.flatMap((c) => c.manageRoleIds)));
    this.assertCanManageElection(interaction, allManageRoles);

    if (dto.action === 'off') {
      await electionRepository.deleteFileConfig(dto.guildId);
      return new EmbedBuilder()
        .setTitle('選舉歸檔功能已關閉')
        .setColor(0xe74c3c)
        .setDescription('已停用選舉結束後的自動歸檔記錄功能。')
        .setTimestamp();
    }

    if (!dto.channelId || !forumChannel || forumChannel.type !== ChannelType.GuildForum) {
      throw new AppError('啟用選舉歸檔功能時，channel 必須指定為論壇頻道 (GuildForum)！', 400);
    }

    await electionRepository.saveFileConfig({
      guildId: dto.guildId,
      channelId: dto.channelId,
      enabled: true,
      updatedAt: new Date().toISOString(),
    });

    return new EmbedBuilder()
      .setTitle('選舉歸檔頻道設定完成')
      .setColor(0x00ffcc)
      .setDescription(`選舉結束 5 分鐘後，系統將自動於 <#${dto.channelId}> 建立完整選舉記錄貼文。`)
      .setTimestamp();
  }

  /**
   * /election_start Autocomplete 支援：自動補全已儲存的選舉名稱 (支援逗號分隔多選)
   *
   * @param guildId 伺服器 ID
   * @param focusedValue 使用者當前輸入值
   */
  public async getElectionAutocompleteChoices(
    guildId: string,
    focusedValue: string
  ): Promise<Array<{ name: string; value: string }>> {
    const names = await electionRepository.getElectionNames(guildId);
    const parts = focusedValue.split(',');
    const prefixParts = parts
      .slice(0, -1)
      .map((p) => p.trim())
      .filter(Boolean);
    const currentInput = (parts[parts.length - 1] || '').trim().toLowerCase();

    const available = names.filter((n) => !prefixParts.includes(n) && n.toLowerCase().includes(currentInput));

    return available.slice(0, 25).map((name) => {
      const fullValue = prefixParts.length > 0 ? `${prefixParts.join(',')},${name}` : name;
      return {
        name: fullValue.slice(0, 100),
        value: fullValue.slice(0, 100),
      };
    });
  }

  /**
   * /election_start 業務邏輯：處理發起精靈啟始或立即終止選舉項目
   *
   * @param interaction Discord 互動事件
   * @param params 指令參數
   */
  public async handleElectionStartCommand(
    interaction: Interaction,
    params: {
      guildId: string;
      userId: string;
      projectName: string;
      action: 'on' | 'off';
      electionChooseRaw: string;
      startDay?: string | null;
      announcementChannelId?: string | null;
    }
  ): Promise<{ embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] }> {
    const projectName = params.projectName.trim();
    if (!projectName) {
      throw new AppError('選舉項目名稱 (election_name_project) 不可為空！', 400);
    }

    // 1. 處理立即終止 / 清除 (action === 'off')
    if (params.action === 'off') {
      const project = await electionRepository.getProject(params.guildId, projectName);
      if (!project) {
        throw new AppError(`找不到名為「${projectName}」的進行中或已排程選舉項目！`, 404);
      }

      const manageRoles = Array.from(new Set(Object.values(project.elections).flatMap((e) => e.config.manageRoleIds)));
      this.assertCanManageElection(interaction, manageRoles);

      // 取消記憶體定時器
      for (const electionName of Object.keys(project.elections)) {
        DynamicTimerManager.cancel(`election:reg:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:poll_start:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:poll_end:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:announce:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:archive:${params.guildId}:${projectName}:${electionName}`);
      }

      await electionRepository.deleteProject(params.guildId, projectName);

      return {
        embed: new EmbedBuilder()
          .setTitle('選舉項目已終止並清除')
          .setColor(0xe74c3c)
          .setDescription(`已立即終止並清除選舉項目 **${projectName}** 的所有排程與活動。`)
          .setTimestamp(),
        components: [],
      };
    }

    // 2. 處理開啟設定精靈 (action === 'on')
    if (!params.startDay || !params.announcementChannelId) {
      throw new AppError('開啟選舉項目時必須指定 start_day 與 announcement_channel！', 400);
    }

    // 驗證日期格式
    this.parseUtc8Timestamp(params.startDay, '00:00');

    const chosenNames = Array.from(
      new Set(
        params.electionChooseRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );

    if (chosenNames.length === 0) {
      throw new AppError('請至少選擇一個已儲存的選舉 (election_choose)！', 400);
    }

    const configs: IElectionConfig[] = [];
    for (const name of chosenNames) {
      const cfg = await electionRepository.getElectionConfig(params.guildId, name);
      if (!cfg) {
        throw new AppError(`找不到名為「${name}」的已儲存選舉，請先使用 /election 建立！`, 404);
      }
      configs.push(cfg);
    }

    const manageRoles = Array.from(new Set(configs.flatMap((c) => c.manageRoleIds)));
    this.assertCanManageElection(interaction, manageRoles);

    const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const session: IElectionWizardSession = {
      sessionId,
      guildId: params.guildId,
      userId: params.userId,
      projectName,
      electionNames: chosenNames,
      startDay: params.startDay.trim(),
      announcementChannelId: params.announcementChannelId,
    };

    await electionRepository.saveWizardSession(session);

    const step1Embed = new EmbedBuilder()
      .setTitle('🗳️ 選舉發起設定 (步驟 1 / 4)')
      .setColor(0x3498db)
      .setDescription('請點擊下方按鈕填寫 **發起選舉公告內容**（將發送於公告頻道）。')
      .addFields(
        { name: '選舉項目', value: projectName, inline: true },
        { name: '舉辦日期 (UTC+8)', value: session.startDay, inline: true },
        { name: '公告頻道', value: `<#${session.announcementChannelId}>`, inline: true },
        { name: '包含選舉', value: chosenNames.join('、'), inline: false }
      )
      .setTimestamp();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`election_wiz_s1:${sessionId}`)
        .setLabel('填寫發起選舉公告內容')
        .setStyle(ButtonStyle.Primary)
    );

    return { embed: step1Embed, components: [row] };
  }

  /**
   * 處理選舉精靈步驟按鈕點擊 (開啟對應 Modal 或執行確認/取消)
   *
   * @param interaction 按鈕交互
   */
  public async handleWizardButton(interaction: ButtonInteraction): Promise<void> {
    const [actionKey, sessionId] = interaction.customId.split(':');
    const session = await electionRepository.getWizardSession(sessionId);

    if (!session) {
      throw new AppError('此設定精靈已過期或不存在，請重新執行 /election_start！', 404);
    }

    if (interaction.user.id !== session.userId) {
      throw new AppError('僅限發起指令的操作者本人進行此精靈設定！', 403);
    }

    if (actionKey === 'election_wiz_s1') {
      const modal = new ModalBuilder().setCustomId(`election_wiz_m1:${sessionId}`).setTitle('步驟 1：發起選舉公告內容');

      const input = new TextInputBuilder()
        .setCustomId('announcement_content')
        .setLabel('請輸入發起選舉公告內容')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(1800);

      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    if (actionKey === 'election_wiz_s2') {
      const modal = new ModalBuilder().setCustomId(`election_wiz_m2:${sessionId}`).setTitle('步驟 2：論壇公告帖標題與內容');

      const titleInput = new TextInputBuilder()
        .setCustomId('post_title')
        .setLabel('請輸入公告帖標題 (若包含多個選舉將作為副標題或預設標題)')
        .setStyle(TextInputStyle.Short)
        .setValue(`${session.electionNames[0]} 公告`.slice(0, 100))
        .setRequired(true)
        .setMaxLength(100);

      const contentInput = new TextInputBuilder()
        .setCustomId('post_content')
        .setLabel('請輸入論壇公告帖內容')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(2000);

      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(titleInput),
        new ActionRowBuilder<TextInputBuilder>().addComponents(contentInput)
      );
      await interaction.showModal(modal);
      return;
    }

    if (actionKey === 'election_wiz_skip') {
      session.pingRoleIds = [];
      await electionRepository.saveWizardSession(session);
      await this.renderWizardConfirmStep(interaction, session);
      return;
    }

    if (actionKey === 'election_wiz_cancel') {
      await electionRepository.deleteWizardSession(sessionId);
      await interaction.update({
        embeds: [
          new EmbedBuilder()
            .setTitle('已取消發起選舉項目')
            .setColor(0xe74c3c)
            .setDescription(`已取消建立選舉項目 **${session.projectName}**。`)
            .setTimestamp(),
        ],
        components: [],
      });
      return;
    }

    if (actionKey === 'election_wiz_ok') {
      await interaction.deferUpdate();
      await this.finalizeWizardAndSchedule(interaction, session);
    }
  }

  /**
   * 處理選舉精靈 Modal 提交
   *
   * @param interaction Modal 提交交互
   */
  public async handleWizardModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    const [actionKey, sessionId] = interaction.customId.split(':');
    const session = await electionRepository.getWizardSession(sessionId);

    if (!session) {
      throw new AppError('此設定精靈已過期或不存在，請重新執行 /election_start！', 404);
    }

    if (interaction.user.id !== session.userId) {
      throw new AppError('僅限發起指令的操作者本人提交此表單！', 403);
    }

    if (actionKey === 'election_wiz_m1') {
      session.announcementContent = interaction.fields.getTextInputValue('announcement_content');
      await electionRepository.saveWizardSession(session);

      const step2Embed = new EmbedBuilder()
        .setTitle('🗳️ 選舉發起設定 (步驟 2 / 4)')
        .setColor(0x3498db)
        .setDescription('已儲存發起選舉公告內容。\n請點擊下方按鈕填寫 **論壇公告帖標題與內容**。')
        .addFields({ name: '已設定公告內容預覽', value: session.announcementContent.slice(0, 500) })
        .setTimestamp();

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`election_wiz_s2:${sessionId}`)
          .setLabel('填寫公告帖標題與內容')
          .setStyle(ButtonStyle.Primary)
      );

      await interaction.reply({ embeds: [step2Embed], components: [row], ephemeral: true });
      return;
    }

    if (actionKey === 'election_wiz_m2') {
      session.postTitle = interaction.fields.getTextInputValue('post_title');
      session.postContent = interaction.fields.getTextInputValue('post_content');
      await electionRepository.saveWizardSession(session);

      const step3Embed = new EmbedBuilder()
        .setTitle('🗳️ 選舉發起設定 (步驟 3 / 4)')
        .setColor(0x3498db)
        .setDescription(
          '已儲存公告帖標題與內容。\n請於下方選單選擇發起選舉公告與投票公告時要艾特的 **身分組 (ping_role，可多選)**；選舉結果公告將不會進行艾特。'
        )
        .addFields(
          { name: '公告帖標題', value: session.postTitle, inline: false },
          { name: '公告帖內容預覽', value: session.postContent.slice(0, 500), inline: false }
        )
        .setTimestamp();

      const roleMenu = new RoleSelectMenuBuilder()
        .setCustomId(`election_wiz_ping:${sessionId}`)
        .setPlaceholder('選擇要艾特的身分組 (可多選)')
        .setMinValues(1)
        .setMaxValues(10);

      const skipRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`election_wiz_skip:${sessionId}`)
          .setLabel('不艾特任何身分組，直接下一步')
          .setStyle(ButtonStyle.Secondary)
      );

      await interaction.reply({
        embeds: [step3Embed],
        components: [new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(roleMenu), skipRow],
        ephemeral: true,
      });
    }
  }

  /**
   * 處理步驟 3 身分組多選選單
   *
   * @param interaction 身分組選單交互
   */
  public async handleWizardRoleSelect(interaction: RoleSelectMenuInteraction): Promise<void> {
    const [, sessionId] = interaction.customId.split(':');
    const session = await electionRepository.getWizardSession(sessionId);

    if (!session) {
      throw new AppError('此設定精靈已過期或不存在，請重新執行 /election_start！', 404);
    }
    if (interaction.user.id !== session.userId) {
      throw new AppError('僅限發起指令的操作者本人進行此設定！', 403);
    }

    session.pingRoleIds = interaction.values;
    await electionRepository.saveWizardSession(session);
    await this.renderWizardConfirmStep(interaction, session);
  }

  /**
   * 渲染步驟 4 確認發起 Embed
   */
  private async renderWizardConfirmStep(
    interaction: ButtonInteraction | RoleSelectMenuInteraction,
    session: IElectionWizardSession
  ): Promise<void> {
    const pingText =
      session.pingRoleIds && session.pingRoleIds.length > 0 ? session.pingRoleIds.map((id) => `<@&${id}>`).join(' ') : '無';

    const confirmEmbed = new EmbedBuilder()
      .setTitle('🗳️ 選舉發起設定 (步驟 4 / 4：最終確認)')
      .setColor(0x57f287)
      .setDescription('請確認以下選舉項目配置，點擊「確認發起選舉」後系統將正式排程並執行。')
      .addFields(
        { name: '選舉項目', value: session.projectName, inline: true },
        { name: '啟動日期 (UTC+8)', value: session.startDay, inline: true },
        { name: '公告頻道', value: `<#${session.announcementChannelId}>`, inline: true },
        { name: '包含選舉', value: session.electionNames.join('、'), inline: false },
        { name: '艾特身分組', value: pingText, inline: false },
        { name: '發起公告內容', value: (session.announcementContent || '').slice(0, 400), inline: false },
        { name: '公告帖標題', value: session.postTitle || '預設標題', inline: false }
      )
      .setTimestamp();

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`election_wiz_ok:${session.sessionId}`)
        .setLabel('確認發起選舉')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`election_wiz_cancel:${session.sessionId}`).setLabel('取消').setStyle(ButtonStyle.Danger)
    );

    await interaction.update({ embeds: [confirmEmbed], components: [row] });
  }

  /**
   * 正式建立 IElectionProject 並註冊排程定時器
   */
  private async finalizeWizardAndSchedule(interaction: ButtonInteraction, session: IElectionWizardSession): Promise<void> {
    const electionsMap: Record<string, IElectionInstanceState> = {};

    for (const electionName of session.electionNames) {
      const cfg = await electionRepository.getElectionConfig(session.guildId, electionName);
      if (!cfg) {
        throw new AppError(`選舉「${electionName}」配置已不存在，無法發起！`, 404);
      }

      const registrationStartAtMs = this.parseUtc8Timestamp(session.startDay, cfg.startTime, 0);
      const pollStartAtMs = this.parseUtc8Timestamp(session.startDay, cfg.pollTime, cfg.electionDurationDays);
      const pollEndAtMs = pollStartAtMs + cfg.pollDurationHours * 60 * 60 * 1000;

      electionsMap[electionName] = {
        config: cfg,
        phase: 'scheduled',
        registrationStartAtMs,
        pollStartAtMs,
        pollEndAtMs,
        candidates: [],
        remindedThreadIds: [],
        votes: {},
      };
    }

    const project: IElectionProject = {
      guildId: session.guildId,
      projectName: session.projectName,
      startDay: session.startDay,
      announcementChannelId: session.announcementChannelId,
      announcementContent: session.announcementContent || '',
      postTitle: session.postTitle || '',
      postContent: session.postContent || '',
      pingRoleIds: session.pingRoleIds || [],
      creatorId: session.userId,
      elections: electionsMap,
      createdAt: new Date().toISOString(),
    };

    await electionRepository.saveProject(project);
    await electionRepository.deleteWizardSession(session.sessionId);

    // 註冊各階段精準定時器並立即檢查是否有已到點的階段
    this.scheduleProjectTimers(interaction.client, project);
    await this.checkScheduledTransitions(interaction.client);

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle('🗳️ 選舉項目已正式排程啟動')
          .setColor(0x00ffcc)
          .setDescription(
            `選舉項目 **${project.projectName}** 已成功建立！系統將依據各選舉設定的東八區時間自動執行公告、參選登記、投票開票與歸檔。`
          )
          .setTimestamp(),
      ],
      components: [],
    });
  }

  /**
   * 為選舉專案註冊記憶體精準定時器 (重啟後由 Cron 輪詢自動銜接)
   */
  public scheduleProjectTimers(client: Client, project: IElectionProject): void {
    for (const [electionName, state] of Object.entries(project.elections)) {
      if (state.phase === 'scheduled') {
        DynamicTimerManager.schedule(
          `election:reg:${project.guildId}:${project.projectName}:${electionName}`,
          new Date(state.registrationStartAtMs),
          async () => {
            await this.checkScheduledTransitions(client);
          }
        );
      }

      if (state.phase === 'scheduled' || state.phase === 'registering') {
        DynamicTimerManager.schedule(
          `election:poll_start:${project.guildId}:${project.projectName}:${electionName}`,
          new Date(state.pollStartAtMs),
          async () => {
            await this.checkScheduledTransitions(client);
          }
        );
      }

      if (state.phase === 'scheduled' || state.phase === 'registering' || state.phase === 'voting') {
        DynamicTimerManager.schedule(
          `election:poll_end:${project.guildId}:${project.projectName}:${electionName}`,
          new Date(state.pollEndAtMs),
          async () => {
            await this.checkScheduledTransitions(client);
          }
        );
      }
    }
  }

  /**
   * 定期巡檢並驅動所有進行中選舉專案的階段轉換 (由 Cron 與精準 Timer 觸發)
   *
   * @param client Discord 客戶端實例
   */
  public async checkScheduledTransitions(client: Client): Promise<void> {
    const projects = await electionRepository.getAllActiveProjects();
    if (projects.length === 0) return;

    const now = Date.now();

    for (const projectSnapshot of projects) {
      const lockKey = RedisKeys.Lock.electionTransition(`${projectSnapshot.guildId}:${projectSnapshot.projectName}`);
      try {
        await lockService.runWithLock(
          {
            lockKey,
            ttlMs: 30000,
            releaseOnSuccess: true,
          },
          async () => {
            const project = await electionRepository.getProject(projectSnapshot.guildId, projectSnapshot.projectName);
            if (!project) return;

            const guild =
              client.guilds.cache.get(project.guildId) || (await client.guilds.fetch(project.guildId).catch(() => null));
            if (!guild) return;

            let modified = false;
            const startedRegistrationNames: string[] = [];
            const startedPollChannelIds: string[] = [];

            for (const [electionName, state] of Object.entries(project.elections)) {
              // 階段 1: scheduled -> registering
              if (state.phase === 'scheduled' && now >= state.registrationStartAtMs) {
                await this.enterRegistrationPhase(guild, project, state);
                startedRegistrationNames.push(electionName);
                modified = true;
              }

              // 階段 2: registering -> voting
              if (state.phase === 'registering' && now >= state.pollStartAtMs) {
                await this.enterVotingPhase(guild, project, state);
                if (!startedPollChannelIds.includes(state.config.electionChannelId)) {
                  startedPollChannelIds.push(state.config.electionChannelId);
                }
                modified = true;
              }

              // 階段 3: voting -> conclude (ended or tie_breaking)
              if (state.phase === 'voting' && now >= state.pollEndAtMs) {
                await this.concludeVotingPhase(client, guild, project, state);
                modified = true;
              }
            }

            // 發送發起選舉文字公告 (若本輪有選舉進入登記階段)
            if (startedRegistrationNames.length > 0) {
              await this.sendRegistrationAnnouncement(guild, project);
            }

            // 發送投票開始文字公告 (若本輪有選舉進入投票階段)
            if (startedPollChannelIds.length > 0) {
              await this.sendVotingStartAnnouncement(guild, project, startedPollChannelIds);
            }

            if (modified) {
              await electionRepository.saveProject(project);
            }

            // 若專案內所有選舉都已結束且完成公告與歸檔，移出進行中索引
            const allFinished = Object.values(project.elections).every(
              (s) => s.phase === 'ended' && s.resultAnnounced && s.archived
            );
            if (allFinished) {
              await electionRepository.removeActiveProjectIndex(project.guildId, project.projectName);
            }
          }
        );
      } catch (err: any) {
        if (err instanceof AppError && err.statusCode === 429) {
          continue;
        }
        console.error(`[ElectionService] 專案 ${projectSnapshot.projectName} 狀態推進異常:`, err.message);
      }
    }
  }

  /**
   * 發送發起選舉文字公告至 announcement_channel
   */
  private async sendRegistrationAnnouncement(guild: Guild, project: IElectionProject): Promise<void> {
    const channel = await this.fetchTextChannel(guild, project.announcementChannelId);
    if (!channel || !('send' in channel)) return;

    const pingText = project.pingRoleIds.map((id) => `<@&${id}>`).join(' ');
    const content = [pingText, project.announcementContent].filter(Boolean).join('\n');

    if (content) {
      await channel.send({ content }).catch((err) => {
        console.warn('[ElectionService] 發送選舉發起公告失敗:', err.message);
      });
    }
  }

  /**
   * 進入登記階段：改頻道名為【登记中】，建立並永久鎖定公告帖
   */
  private async enterRegistrationPhase(guild: Guild, project: IElectionProject, state: IElectionInstanceState): Promise<void> {
    state.phase = 'registering';

    const forumChannel = await this.fetchForumChannel(guild, state.config.electionChannelId);
    if (!forumChannel) return;

    await this.syncForumChannelStatusTag(forumChannel, '【登记中】');

    const announceTagId = await this.ensureForumTag(forumChannel, ['公告'], '公告');
    const threadTitle =
      Object.keys(project.elections).length === 1 && project.postTitle ? project.postTitle : `${state.config.electionName} 公告`;

    try {
      const postThread = await forumChannel.threads.create({
        name: threadTitle.slice(0, 100),
        message: { content: project.postContent || `${state.config.electionName} 選舉已開始登記。` },
        appliedTags: announceTagId ? [announceTagId] : undefined,
      });

      state.announcementThreadId = postThread.id;
      await postThread.setLocked(true).catch(() => {});
    } catch (err: any) {
      console.error(`[ElectionService] 建立論壇公告帖失敗 (${state.config.electionName}):`, err.message);
    }
  }

  /**
   * 查詢指定論壇頻道內目前處於登記中 (registering) 的所有選舉實例
   */
  private async findRegisteringElectionsInForum(
    guildId: string,
    forumId: string
  ): Promise<Array<{ project: IElectionProject; electionName: string; state: IElectionInstanceState }>> {
    const projects = await electionRepository.getAllActiveProjects();
    const results: Array<{
      project: IElectionProject;
      electionName: string;
      state: IElectionInstanceState;
    }> = [];

    for (const project of projects) {
      if (project.guildId !== guildId) continue;

      for (const [electionName, state] of Object.entries(project.elections)) {
        if (state.phase === 'registering' && state.config.electionChannelId === forumId) {
          results.push({ project, electionName, state });
        }
      }
    }

    return results;
  }

  /**
   * 改用非同步查詢論壇 availableTags 並比對匹配選舉
   */
  private async resolveMatchingElectionForThread(thread: AnyThreadChannel): Promise<{
    project: IElectionProject;
    electionName: string;
    state: IElectionInstanceState;
    allRegistering: IElectionInstanceState[];
  } | null> {
    if (!thread.parentId || !thread.guildId) return null;

    const list = await this.findRegisteringElectionsInForum(thread.guildId, thread.parentId);
    if (list.length === 0) return null;

    const allRegistering = list.map((l) => l.state);
    if (list.length === 1 && !list[0].state.config.electionTag) {
      return { ...list[0], allRegistering };
    }

    const forumChannel = await this.fetchForumChannel(thread.guild, thread.parentId);
    if (!forumChannel) return null;

    const appliedIds = thread.appliedTags || [];
    for (const item of list) {
      const tagName = item.state.config.electionTag;
      if (!tagName) continue;

      const matchedTag = forumChannel.availableTags.find((t) => appliedIds.includes(t.id) && t.name === tagName);
      if (matchedTag) {
        return { ...item, allRegistering };
      }
    }

    // 若有多個進行中選舉，其中有無設定 tag 的預設選舉作為最後備援
    const untaggedFallback = list.find((l) => !l.state.config.electionTag);
    if (untaggedFallback && list.every((l) => !l.state.config.electionTag)) {
      return { ...untaggedFallback, allRegistering };
    }

    return null;
  }

  /**
   * 執行候選人自動登記並發送「撤銷登記」按鈕
   */
  private async registerCandidateFromThread(thread: AnyThreadChannel, projectName: string, electionName: string): Promise<void> {
    const lockKey = RedisKeys.Lock.electionRegister(thread.id);
    await lockService
      .runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
        const project = await electionRepository.getProject(thread.guildId, projectName);
        if (!project) return;

        const state = project.elections[electionName];
        if (!state || state.phase !== 'registering') return;

        if (state.candidates.some((c) => c.threadId === thread.id)) return;

        let ownerId: string | null = thread.ownerId || null;
        if (!ownerId) {
          const starter = await thread.fetchStarterMessage().catch(() => null);
          ownerId = starter?.author?.id || null;
        }
        if (!ownerId) return;

        const member = await thread.guild.members.fetch(ownerId).catch(() => null);
        if (!member || member.user.bot) return;

        // 檢查是否具備 poll_role 參選資格
        if (!member.roles.cache.has(state.config.pollRoleId)) {
          await thread
            .send(`<@${ownerId}> 您尚未擁有參選與投票身分組 <@&${state.config.pollRoleId}>，無法自動登記為候選人。`)
            .catch(() => {});
          return;
        }

        // 檢查是否已於本選舉登記為有效候選人
        if (state.candidates.some((c) => c.userId === ownerId && !c.withdrawn)) {
          await thread.send(`<@${ownerId}> 您已在本場選舉「${electionName}」登記為候選人，無需重複登記。`).catch(() => {});
          return;
        }

        const candidateNumber = state.candidates.length + 1;
        const candidate: IElectionCandidate = {
          candidateNumber,
          userId: ownerId,
          username: member.user.username,
          displayName: member.displayName,
          threadId: thread.id,
          threadUrl: thread.url,
          withdrawn: false,
        };

        state.candidates.push(candidate);
        await electionRepository.saveProject(project);

        const chineseNum = this.toChineseNumber(candidateNumber);
        const withdrawRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`election_withdraw:${candidateNumber}`)
            .setLabel('撤销登记')
            .setStyle(ButtonStyle.Danger)
        );

        await thread.send({
          content: `已自动登记为第${chineseNum}号候选人（${electionName}）`,
          components: [withdrawRow],
        });
      })
      .catch((err) => {
        console.error(`[ElectionService] 自動登記候選人失敗 (${thread.id}):`, err.message);
      });
  }

  /**
   * 覆寫版 handleCandidateThreadCreate (使用非同步標籤比對)
   */
  public async processNewCandidateThread(thread: AnyThreadChannel): Promise<void> {
    if (!thread.parentId || !thread.guildId) return;

    const list = await this.findRegisteringElectionsInForum(thread.guildId, thread.parentId);
    if (list.length === 0) return;

    const isSystemPost = list.some(({ state }) => state.announcementThreadId === thread.id || state.voteThreadId === thread.id);
    if (isSystemPost) return;

    let ownerId: string | null = thread.ownerId || null;
    if (!ownerId) {
      const starter = await thread.fetchStarterMessage().catch(() => null);
      ownerId = starter?.author?.id || null;
    }
    if (ownerId && ownerId === thread.client.user?.id) return;

    const matched = await this.resolveMatchingElectionForThread(thread);
    if (matched) {
      DynamicTimerManager.schedule(`election:cand:${thread.id}`, new Date(Date.now() + 10000), async () => {
        await this.registerCandidateFromThread(thread, matched.project.projectName, matched.electionName);
      });
      return;
    }

    const taggedOptions = list.map((l) => l.state.config.electionTag).filter((t): t is string => Boolean(t));

    if (taggedOptions.length > 0 && ownerId) {
      const lockKey = RedisKeys.Lock.electionRegister(thread.id);
      await lockService
        .runWithLock({ lockKey, ttlMs: 5000, releaseOnSuccess: true }, async () => {
          const project = await electionRepository.getProject(list[0].project.guildId, list[0].project.projectName);
          if (!project) return;
          const firstState = project.elections[list[0].electionName];
          if (!firstState || firstState.remindedThreadIds.includes(thread.id)) return;

          firstState.remindedThreadIds.push(thread.id);
          await electionRepository.saveProject(project);

          await thread.send({
            content: `<@${ownerId}> 您尚未選擇對應的選舉標籤！請為本貼文加上標籤：**${taggedOptions.join(' / ')}**，添加後 1 秒內系統將自動為您完成候選人登記。`,
          });
        })
        .catch(() => {});
    }
  }

  /**
   * 覆寫版 handleCandidateThreadUpdate (使用非同步標籤比對)
   */
  public async processUpdatedCandidateThread(oldThread: AnyThreadChannel, newThread: AnyThreadChannel): Promise<void> {
    if (!newThread.parentId || !newThread.guildId) return;

    const oldTags = oldThread.appliedTags || [];
    const newTags = newThread.appliedTags || [];
    const tagsChanged = oldTags.length !== newTags.length || newTags.some((id) => !oldTags.includes(id));
    if (!tagsChanged) return;

    const matched = await this.resolveMatchingElectionForThread(newThread);
    if (!matched) return;

    if (matched.state.candidates.some((c) => c.threadId === newThread.id)) return;

    DynamicTimerManager.schedule(`election:cand:${newThread.id}`, new Date(Date.now() + 1000), async () => {
      await this.registerCandidateFromThread(newThread, matched.project.projectName, matched.electionName);
    });
  }

  /**
   * 處理「撤销登记」按鈕點擊 (僅貼主本人與 manage_role 可點，只許撤銷一次)
   *
   * @param interaction 按鈕交互
   */
  public async handleWithdrawButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const threadId = interaction.channelId;
    const candidateNumber = Number(interaction.customId.split(':')[1]);
    const guildId = interaction.guildId;
    if (!guildId || !threadId || Number.isNaN(candidateNumber)) {
      throw new AppError('無效的撤銷登記操作！', 400);
    }

    const projects = await electionRepository.getAllActiveProjects();
    let targetProject: IElectionProject | null = null;
    let targetElectionName = '';

    for (const p of projects) {
      if (p.guildId !== guildId) continue;
      for (const [eName, state] of Object.entries(p.elections)) {
        if (state.candidates.some((c) => c.threadId === threadId && c.candidateNumber === candidateNumber)) {
          targetProject = p;
          targetElectionName = eName;
          break;
        }
      }
      if (targetProject) break;
    }

    if (!targetProject || !targetElectionName) {
      throw new AppError('找不到對應的候選人登記紀錄或該選舉已結束！', 404);
    }

    const state = targetProject.elections[targetElectionName];
    if (state.phase !== 'registering') {
      throw new AppError('登記階段已結束，無法再撤銷登記！', 400);
    }

    const candidate = state.candidates.find((c) => c.threadId === threadId && c.candidateNumber === candidateNumber);
    if (!candidate) {
      throw new AppError('找不到該候選人紀錄！', 404);
    }

    const isOwner = interaction.user.id === candidate.userId;
    const isManager =
      Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) ||
      PermissionGuard.hasRole(interaction, state.config.manageRoleIds);

    if (!isOwner && !isManager) {
      throw new AppError('僅限貼主本人或選舉管理身分組可點擊「撤销登记」！', 403);
    }

    if (candidate.withdrawn) {
      throw new AppError('此參選貼文已撤銷登記過一次，無法重複操作！', 400);
    }

    candidate.withdrawn = true;
    await electionRepository.saveProject(targetProject);

    // 停用原訊息的撤銷按鈕
    const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`election_withdraw:${candidateNumber}`)
        .setLabel('已撤销登记')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true)
    );

    await interaction.message.edit({ components: [disabledRow] }).catch(() => {});

    if (interaction.channel && 'send' in interaction.channel) {
      await interaction.channel.send(
        `第${this.toChineseNumber(candidateNumber)}号候选人 <@${candidate.userId}> 已由 <@${interaction.user.id}> 撤销登记。`
      );
    }

    await BaseResponse.send(interaction, '已成功撤銷候選人登記。', true);
  }

  /**
   * 進入投票階段：改頻道名為【投票中】、建立並鎖定投票所貼文
   */
  private async enterVotingPhase(guild: Guild, project: IElectionProject, state: IElectionInstanceState): Promise<void> {
    state.phase = 'voting';

    const forumChannel = await this.fetchForumChannel(guild, state.config.electionChannelId);
    if (!forumChannel) return;

    await this.syncForumChannelStatusTag(forumChannel, '【投票中】');

    const voteTagId = await this.ensureForumTag(forumChannel, ['投开票所', '投開票所'], '投开票所');

    const activeCandidates = state.candidates.filter((c) => !c.withdrawn);
    const candidateLines =
      activeCandidates.length > 0
        ? activeCandidates.map(
            (c) => `**[${this.toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl}) （${c.username}）**`
          )
        : ['（本次選舉尚無有效參選人）'];

    try {
      const voteThread = await forumChannel.threads.create({
        name: `${state.config.electionName} 投票所`.slice(0, 100),
        message: { content: candidateLines.join('\n') },
        appliedTags: voteTagId ? [voteTagId] : undefined,
      });

      state.voteThreadId = voteThread.id;

      if (activeCandidates.length > 0) {
        const pollEndUnix = Math.floor(state.pollEndAtMs / 1000);
        const embedDesc = [
          ...activeCandidates.map((c) => `**[${this.toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})**`),
          '',
          `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
          `⏱️ 期限为 <t:${pollEndUnix}:F> (<t:${pollEndUnix}:R>)`,
          `🔢 仅投给 ${state.config.voting} 位`,
          `↩️ 允许改票`,
          `㊙️ 匿名投票`,
        ].join('\n');

        const voteEmbed = new EmbedBuilder().setTitle(`🗳️ 投票所`).setDescription(embedDesc).setColor(0x5865f2).setTimestamp();

        const options = [
          ...activeCandidates.map((c) => ({
            label: `${this.toChineseNumber(c.candidateNumber)}号参选人（${c.displayName}）`.slice(0, 100),
            value: String(c.candidateNumber),
          })),
          {
            label: '无（撤销投票）',
            description: '清除您目前的所有投票選擇',
            value: 'none',
          },
        ];

        const maxSelectable = Math.min(state.config.voting, activeCandidates.length);
        const selectMenu = new StringSelectMenuBuilder()
          .setCustomId('election_vote')
          .setPlaceholder(`請選擇最多 ${maxSelectable} 位候選人 (匿名投票)`)
          .setMinValues(1)
          .setMaxValues(maxSelectable)
          .addOptions(options.slice(0, 25));

        const sentMsg = await voteThread.send({
          embeds: [voteEmbed],
          components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu)],
        });
        state.voteMessageId = sentMsg.id;
      }

      // 投票期間鎖定投票所貼文直到投票結束
      await voteThread.setLocked(true).catch(() => {});
    } catch (err: any) {
      console.error(`[ElectionService] 建立投票所貼文失敗 (${state.config.electionName}):`, err.message);
    }
  }

  /**
   * 發送投票開始公告至 announcement_channel
   */
  private async sendVotingStartAnnouncement(guild: Guild, project: IElectionProject, channelIds: string[]): Promise<void> {
    const channel = await this.fetchTextChannel(guild, project.announcementChannelId);
    if (!channel || !('send' in channel)) return;

    const pingText = project.pingRoleIds.map((id) => `<@&${id}>`).join(' ');
    const channelMentions = channelIds.map((id) => `<#${id}>`).join('\n');

    const lines = ['# __🗳️  选举投票已开始 🗳️__', '## 请各位选民开始投票', pingText, channelMentions].filter(Boolean);

    await channel.send({ content: lines.join('\n') }).catch((err) => {
      console.warn('[ElectionService] 發送投票開始公告失敗:', err.message);
    });
  }

  /**
   * 處理匿名投票選單互動 (election_vote)
   *
   * @param interaction 下拉選單交互
   */
  public async handleVoteSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const guildId = interaction.guildId;
    const threadId = interaction.channelId;
    if (!guildId || !threadId) {
      throw new AppError('無效的投票操作環境！', 400);
    }

    const projects = await electionRepository.getAllActiveProjects();
    let targetProject: IElectionProject | null = null;
    let targetElectionName = '';

    for (const p of projects) {
      if (p.guildId !== guildId) continue;
      for (const [eName, state] of Object.entries(p.elections)) {
        if (state.voteThreadId === threadId) {
          targetProject = p;
          targetElectionName = eName;
          break;
        }
      }
      if (targetProject) break;
    }

    if (!targetProject || !targetElectionName) {
      throw new AppError('找不到對應的進行中投票所！', 404);
    }

    const state = targetProject.elections[targetElectionName];
    if (state.phase !== 'voting' || Date.now() >= state.pollEndAtMs) {
      throw new AppError('投票時間已結束！', 400);
    }

    PermissionGuard.requireRole(
      interaction,
      state.config.pollRoleId,
      `僅限擁有 <@&${state.config.pollRoleId}> 身分組的選民參與投票！`
    );

    const values = interaction.values;
    if (values.includes('none')) {
      if (values.length > 1) {
        throw new AppError('選擇「无（撤销投票）」時請勿同時勾選候選人！', 400);
      }

      delete state.votes[interaction.user.id];
      await electionRepository.saveProject(targetProject);
      await BaseResponse.send(interaction, '已撤銷您的投票選擇。', true);
      return;
    }

    const pickedNumbers = values.map((v) => Number(v)).filter((n) => !Number.isNaN(n));
    if (pickedNumbers.length === 0 || pickedNumbers.length > state.config.voting) {
      throw new AppError(`每位選民最多僅能投給 ${state.config.voting} 位候選人！`, 400);
    }

    state.votes[interaction.user.id] = pickedNumbers;
    await electionRepository.saveProject(targetProject);

    const chosenLabels = pickedNumbers.map((num) => `${this.toChineseNumber(num)}号参选人`).join('、');

    await BaseResponse.send(interaction, `已完成匿名投票（可隨時改票）：您本次選擇了 **${chosenLabels}**。`, true);
  }

  /**
   * 投票時間結束：解除投票帖鎖定、更新頻道名為【已结束】、刷新投票 Embed、判定勝選或平票抽籤
   */
  private async concludeVotingPhase(
    client: Client,
    guild: Guild,
    project: IElectionProject,
    state: IElectionInstanceState
  ): Promise<void> {
    const forumChannel = await this.fetchForumChannel(guild, state.config.electionChannelId);
    if (forumChannel) {
      await this.syncForumChannelStatusTag(forumChannel, '【已结束】');
    }

    // 解除投票帖鎖定並刷新投票結果 Embed
    const { activeCandidates, counts, totalVotes } = this.tallyVotes(state);
    const pollEndUnix = Math.floor(state.pollEndAtMs / 1000);

    if (state.voteThreadId) {
      const voteThread =
        guild.channels.cache.get(state.voteThreadId) || (await guild.channels.fetch(state.voteThreadId).catch(() => null));

      if (voteThread && voteThread.isThread()) {
        await voteThread.setLocked(false).catch(() => {});

        if (state.voteMessageId) {
          const voteMsg = await voteThread.messages.fetch(state.voteMessageId).catch(() => null);
          if (voteMsg) {
            const resultLines = activeCandidates.map((c) => {
              const v = counts.get(c.candidateNumber) || 0;
              const { pct, bar } = this.buildProgressBar(v, totalVotes);
              return `**[${this.toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})**  ${v}票  •  ${pct}%\n\`${bar}\``;
            });

            const updatedEmbed = new EmbedBuilder()
              .setTitle('🗳️ 投票所')
              .setDescription(
                [
                  `📊 总票数：${totalVotes}`,
                  ...resultLines,
                  '',
                  `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
                  `⏱️ 期限为 <t:${pollEndUnix}:F>`,
                  `🔢 仅投给 ${state.config.voting} 位`,
                  `↩️ 允许改票`,
                  `㊙️ 匿名投票`,
                ].join('\n')
              )
              .setColor(0x57f287)
              .setTimestamp();

            await voteMsg.edit({ embeds: [updatedEmbed], components: [] }).catch(() => {});
          }
        }
      }
    }

    if (activeCandidates.length === 0) {
      state.phase = 'ended';
      state.finalWinnerUserIds = [];
      this.scheduleResultAndArchive(client, project, state);
      return;
    }

    // 計算勝選者或平票者 (依得票由高到低排序，取 seats = min(voting, activeCandidates.length))
    const seats = Math.min(state.config.voting, activeCandidates.length);
    const sorted = [...activeCandidates].sort(
      (a, b) => (counts.get(b.candidateNumber) || 0) - (counts.get(a.candidateNumber) || 0)
    );

    const cutoffVotes = counts.get(sorted[seats - 1].candidateNumber) || 0;
    const strictlyAbove = sorted.filter((c) => (counts.get(c.candidateNumber) || 0) > cutoffVotes);
    const atCutoff = sorted.filter((c) => (counts.get(c.candidateNumber) || 0) === cutoffVotes);
    const remainingSeats = seats - strictlyAbove.length;

    if (atCutoff.length > remainingSeats) {
      // 發生平票，進入平票抽籤階段
      state.phase = 'tie_breaking';
      state.confirmedWinnerNumbers = strictlyAbove.map((c) => c.candidateNumber);
      state.tiedCandidateNumbers = atCutoff.map((c) => c.candidateNumber);
      state.drawAgreedUserIds = [];

      if (state.voteThreadId) {
        const voteThread =
          guild.channels.cache.get(state.voteThreadId) || (await guild.channels.fetch(state.voteThreadId).catch(() => null));

        if (voteThread && voteThread.isThread()) {
          const mentionText = atCutoff.map((c) => `<@${c.userId}>`).join(' ');
          const drawEmbed = new EmbedBuilder()
            .setTitle('⚖️ 平票抽籤通知')
            .setColor(0xfee75c)
            .setDescription(
              [
                `本次選舉在 ${cutoffVotes} 票處出現平票，以下候選人將依原候選人編號進行抽籤決定剩餘 ${remainingSeats} 席名額：`,
                ...atCutoff.map((c) => `• ${this.toChineseNumber(c.candidateNumber)}号候选人：<@${c.userId}>`),
                '',
                `請所有平票候選人點擊下方「同意抽签」按鈕，**必須全員同意**後系統將立即執行抽籤！`,
                `目前同意進度：0 / ${atCutoff.length}`,
              ].join('\n')
            )
            .setTimestamp();

          const drawRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId('election_draw_agree').setLabel('同意抽签').setStyle(ButtonStyle.Primary)
          );

          const drawMsg = await voteThread.send({
            content: mentionText,
            embeds: [drawEmbed],
            components: [drawRow],
          });
          state.drawMessageId = drawMsg.id;
        }
      }
      return;
    }

    // 無平票：直接產生最終勝選名單
    state.phase = 'ended';
    const winners = [...strictlyAbove, ...atCutoff];
    state.finalWinnerUserIds = winners.map((c) => c.userId);
    this.scheduleResultAndArchive(client, project, state);
  }

  /**
   * 處理「同意抽签」按鈕互動
   *
   * @param interaction 按鈕交互
   */
  public async handleDrawAgreeButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const guildId = interaction.guildId;
    const threadId = interaction.channelId;
    if (!guildId || !threadId) {
      throw new AppError('無效的抽籤操作環境！', 400);
    }

    const projects = await electionRepository.getAllActiveProjects();
    let targetProject: IElectionProject | null = null;
    let targetElectionName = '';

    for (const p of projects) {
      if (p.guildId !== guildId) continue;
      for (const [eName, state] of Object.entries(p.elections)) {
        if (state.voteThreadId === threadId && state.phase === 'tie_breaking') {
          targetProject = p;
          targetElectionName = eName;
          break;
        }
      }
      if (targetProject) break;
    }

    if (!targetProject || !targetElectionName) {
      throw new AppError('找不到進行中的平票抽籤！', 404);
    }

    const lockKey = RedisKeys.Lock.electionDraw(targetProject.projectName, targetElectionName);
    await lockService.runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
      const project = await electionRepository.getProject(guildId, targetProject!.projectName);
      if (!project) return;
      const state = project.elections[targetElectionName];
      if (!state || state.phase !== 'tie_breaking') {
        throw new AppError('此平票抽籤已經結束！', 400);
      }

      const tiedNumbers = state.tiedCandidateNumbers || [];
      const tiedCandidates = state.candidates.filter((c) => tiedNumbers.includes(c.candidateNumber));
      const matchedCandidate = tiedCandidates.find((c) => c.userId === interaction.user.id);

      if (!matchedCandidate) {
        throw new AppError('僅限本次平票的候選人本人可點擊同意抽籤！', 403);
      }

      const agreed = state.drawAgreedUserIds || [];
      if (agreed.includes(interaction.user.id)) {
        throw new AppError('您已經點擊過同意抽籤，請等待其他平票候選人確認！', 400);
      }

      agreed.push(interaction.user.id);
      state.drawAgreedUserIds = agreed;

      // 檢查是否全員同意
      if (agreed.length < tiedCandidates.length) {
        await electionRepository.saveProject(project);

        if (state.drawMessageId && interaction.channel && 'messages' in interaction.channel) {
          const drawMsg = await interaction.channel.messages.fetch(state.drawMessageId).catch(() => null);
          if (drawMsg) {
            const seats = Math.min(state.config.voting, state.candidates.filter((c) => !c.withdrawn).length);
            const remainingSeats = seats - (state.confirmedWinnerNumbers?.length || 0);
            const updatedEmbed = new EmbedBuilder()
              .setTitle('⚖️ 平票抽籤通知')
              .setColor(0xfee75c)
              .setDescription(
                [
                  `以下候選人將依原候選人編號進行抽籤決定剩餘 ${remainingSeats} 席名額：`,
                  ...tiedCandidates.map(
                    (c) =>
                      `• ${this.toChineseNumber(c.candidateNumber)}号候选人：<@${c.userId}> (${agreed.includes(c.userId) ? '已同意' : '等待中'})`
                  ),
                  '',
                  `目前同意進度：${agreed.length} / ${tiedCandidates.length}`,
                ].join('\n')
              )
              .setTimestamp();
            await drawMsg.edit({ embeds: [updatedEmbed] }).catch(() => {});
          }
        }

        await BaseResponse.send(interaction, '已記錄您的同意，等待其他平票候選人確認中。', true);
        return;
      }

      // 全員同意：執行公平隨機抽籤
      const activeCount = state.candidates.filter((c) => !c.withdrawn).length;
      const seats = Math.min(state.config.voting, activeCount);
      const remainingSeats = Math.max(1, seats - (state.confirmedWinnerNumbers?.length || 0));

      const shuffled = [...tiedCandidates].sort(() => Math.random() - 0.5);
      const drawnWinners = shuffled.slice(0, remainingSeats);

      const confirmedUsers = state.candidates
        .filter((c) => (state.confirmedWinnerNumbers || []).includes(c.candidateNumber))
        .map((c) => c.userId);

      state.finalWinnerUserIds = [...confirmedUsers, ...drawnWinners.map((c) => c.userId)];
      state.phase = 'ended';
      await electionRepository.saveProject(project);

      if (state.drawMessageId && interaction.channel && 'messages' in interaction.channel) {
        const drawMsg = await interaction.channel.messages.fetch(state.drawMessageId).catch(() => null);
        if (drawMsg) {
          const resultEmbed = new EmbedBuilder()
            .setTitle('⚖️ 平票抽籤結果已出爐')
            .setColor(0x57f287)
            .setDescription(
              [
                '所有平票候選人皆已同意抽籤，最終中籤名單如下：',
                ...drawnWinners.map((c) => `• ${this.toChineseNumber(c.candidateNumber)}号候选人 <@${c.userId}> 中籤勝出`),
              ].join('\n')
            )
            .setTimestamp();
          await drawMsg.edit({ embeds: [resultEmbed], components: [] }).catch(() => {});
        }
      }

      await BaseResponse.send(interaction, '全員已同意，抽籤結果已公布！', true);
      this.scheduleResultAndArchive(interaction.client, project, state);
    });
  }

  /**
   * 排程 15 秒後發布結果公告與替換身分組，以及 5 分鐘後進行 /election_file 歸檔
   */
  private scheduleResultAndArchive(client: Client, project: IElectionProject, state: IElectionInstanceState): void {
    const eName = state.config.electionName;

    DynamicTimerManager.schedule(
      `election:announce:${project.guildId}:${project.projectName}:${eName}`,
      new Date(Date.now() + 15000),
      async () => {
        await this.executeResultAnnouncementAndRoleUpdate(client, project.guildId, project.projectName, eName);
      }
    );

    DynamicTimerManager.schedule(
      `election:archive:${project.guildId}:${project.projectName}:${eName}`,
      new Date(Date.now() + 5 * 60 * 1000),
      async () => {
        await this.executeElectionArchive(client, project.guildId, project.projectName, eName);
      }
    );
  }

  /**
   * 15 秒後執行：發送選舉結果文字公告 + 清除原 election_role 成員並賦予勝選者
   */
  private async executeResultAnnouncementAndRoleUpdate(
    client: Client,
    guildId: string,
    projectName: string,
    electionName: string
  ): Promise<void> {
    const project = await electionRepository.getProject(guildId, projectName);
    if (!project) return;

    const state = project.elections[electionName];
    if (!state || state.resultAnnounced) return;

    const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return;

    const winnerIds = state.finalWinnerUserIds || [];
    const announcementChannel = await this.fetchTextChannel(guild, project.announcementChannelId);

    if (announcementChannel && 'send' in announcementChannel) {
      const winnerMentions = winnerIds.length > 0 ? winnerIds.map((id) => `<@${id}>`).join(' ') : '（本次無當選人）';
      const resultText = [
        `# __📢 本次${project.projectName}选举结束 📢__`,
        `## 恭喜${winnerMentions}当选为<@&${state.config.electionRoleId}>`,
      ].join('\n');

      await announcementChannel.send({ content: resultText }).catch((err) => {
        console.warn('[ElectionService] 發送選舉結果公告失敗:', err.message);
      });
    }

    // 清除 election_role 原有成員並替換為勝選用戶
    if (winnerIds.length > 0) {
      try {
        const members = await discordRepository.getGuildMembers(guild);
        const roleId = state.config.electionRoleId;

        for (const member of members.values()) {
          if (member.roles.cache.has(roleId) && !winnerIds.includes(member.id)) {
            await member.roles.remove(roleId, `選舉「${electionName}」結束，卸任清除`).catch(() => {});
          }
        }

        for (const winnerId of winnerIds) {
          const winnerMember = members.get(winnerId) || (await guild.members.fetch(winnerId).catch(() => null));
          if (winnerMember && !winnerMember.roles.cache.has(roleId)) {
            await winnerMember.roles.add(roleId, `選舉「${electionName}」勝選就任`).catch(() => {});
          }
        }
      } catch (err: any) {
        console.error(`[ElectionService] 替換勝選身分組失敗 (${electionName}):`, err.message);
      }
    }

    state.resultAnnounced = true;
    await electionRepository.saveProject(project);
  }

  /**
   * 5 分鐘後執行：在 /election_file 指定論壇頻道建立歷史記錄貼文與第一則開票統計 Embed 評論
   */
  private async executeElectionArchive(
    client: Client,
    guildId: string,
    projectName: string,
    electionName: string
  ): Promise<void> {
    const project = await electionRepository.getProject(guildId, projectName);
    if (!project) return;

    const state = project.elections[electionName];
    if (!state || state.archived) return;

    const fileConfig = await electionRepository.getFileConfig(guildId);
    if (!fileConfig || !fileConfig.enabled) {
      state.archived = true;
      await electionRepository.saveProject(project);
      return;
    }

    const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return;

    const archiveForum = await this.fetchForumChannel(guild, fileConfig.channelId);
    if (!archiveForum) return;

    const activeCandidates = state.candidates.filter((c) => !c.withdrawn);
    const withdrawnCandidates = state.candidates.filter((c) => c.withdrawn);

    const regStartUnix = Math.floor(state.registrationStartAtMs / 1000);
    const regEndUnix = Math.floor(state.pollStartAtMs / 1000);
    const pollStartUnix = Math.floor(state.pollStartAtMs / 1000);
    const pollEndUnix = Math.floor(state.pollEndAtMs / 1000);

    const activeLines =
      activeCandidates.length > 0
        ? activeCandidates.map((c) => `[${this.toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})`)
        : ['无'];

    const withdrawnLines =
      withdrawnCandidates.length > 0
        ? withdrawnCandidates.map((c) => `[${this.toChineseNumber(c.candidateNumber)}号退选人](${c.threadUrl})`)
        : ['无'];

    const postBody = [
      `登记日期开始：<t:${regStartUnix}:F>`,
      `登记日期结束：<t:${regEndUnix}:F>`,
      `投票日期开始：<t:${pollStartUnix}:F>`,
      `投票日期结束：<t:${pollEndUnix}:F>`,
      '',
      `选举身份组：<@&${state.config.electionRoleId}>`,
      `投票身份组：<@&${state.config.pollRoleId}>`,
      '',
      '参选人：',
      ...activeLines,
      '',
      '退出选举的参选人：',
      ...withdrawnLines,
    ].join('\n');

    try {
      const archiveThread = await archiveForum.threads.create({
        name: `${project.projectName} ${electionName} 记录`.slice(0, 100),
        message: { content: postBody },
      });

      const { counts, totalVotes } = this.tallyVotes(state);
      const statLines = activeCandidates.map((c) => {
        const v = counts.get(c.candidateNumber) || 0;
        const { pct, bar } = this.buildProgressBar(v, totalVotes);
        return `**${this.toChineseNumber(c.candidateNumber)}号参选人（${c.displayName}）**${v}票  •  ${pct}%\n\`${bar}\``;
      });

      const archiveEmbed = new EmbedBuilder()
        .setTitle(`📊 投票总计：${totalVotes}票`)
        .setColor(0x00ffcc)
        .setDescription(
          [
            ...(statLines.length > 0 ? statLines : ['（無有效候選人）']),
            '',
            `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
            `⏱️ 期限为 <t:${pollEndUnix}:F>`,
            `🔢 仅投给 ${state.config.voting} 位`,
            `↩️ 允许改票`,
            `㊙️ 匿名投票`,
          ].join('\n')
        )
        .setTimestamp();

      await archiveThread.send({ embeds: [archiveEmbed] });

      state.archived = true;
      await electionRepository.saveProject(project);

      const allFinished = Object.values(project.elections).every((s) => s.phase === 'ended' && s.resultAnnounced && s.archived);
      if (allFinished) {
        await electionRepository.removeActiveProjectIndex(project.guildId, project.projectName);
      }
    } catch (err: any) {
      console.error(`[ElectionService] 建立選舉歸檔貼文失敗 (${electionName}):`, err.message);
    }
  }
}

export const electionService = new ElectionService();
