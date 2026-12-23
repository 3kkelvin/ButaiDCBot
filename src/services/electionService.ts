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
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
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
  buildEmbedSafeContent,
  buildProgressBar,
  buildVoterListPages,
  chunkLines,
  fisherYatesShuffle,
  mergePagedBallot,
  parseUtc8Timestamp,
  resolveElectionWinners,
  tallyVotes,
  toChineseNumber,
} from '../utils/electionHelper';
import {
  IElectionCandidate,
  IElectionConfig,
  IElectionFileSetupDTO,
  IElectionInstanceState,
  IElectionProject,
  IElectionSetupDTO,
  IElectionWizardSession,
} from '../models/election/electionDTO';

const DRAW_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const ANNOUNCE_DELAY_MS = 15 * 1000;
const ARCHIVE_DELAY_MS = 5 * 60 * 1000;
const ROLE_UPDATE_BATCH_SIZE = 5;

/**
 * 選舉自動化系統業務邏輯層 (BLL)
 */
export class ElectionService {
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
   * 聚合計算單一論壇頻道內所有進行中選舉的整體狀態，避免同頻道多選舉互相覆蓋頻道標籤
   * 優先順序：投票中 > 登記中 > 已结束
   *
   * @param guild Discord 伺服器實例
   * @param forumId 論壇頻道 ID
   * @param guildProjects 該伺服器進行中選舉專案清單 (可選，若已讀取可傳入複用)
   */
  private async syncForumChannelAggregateStatus(
    guild: Guild,
    forumId: string,
    guildProjects?: IElectionProject[]
  ): Promise<void> {
    const forumChannel = await this.fetchForumChannel(guild, forumId);
    if (!forumChannel) return;

    const projects = guildProjects || (await electionRepository.getAllActiveProjects()).filter((p) => p.guildId === guild.id);

    const forumStates: IElectionInstanceState[] = [];
    for (const p of projects) {
      for (const s of Object.values(p.elections)) {
        if (s.config.electionChannelId === forumId) {
          forumStates.push(s);
        }
      }
    }

    const hasVoting = forumStates.some((s) => s.phase === 'voting');
    const hasRegistering = forumStates.some((s) => s.phase === 'registering');

    let targetCustomName: string | undefined;
    if (hasVoting) {
      targetCustomName = forumStates.find((s) => s.phase === 'voting' && s.config.pollChannelName)?.config.pollChannelName;
    } else if (hasRegistering) {
      targetCustomName = forumStates.find((s) => s.phase === 'registering' && s.config.electionChannelName)?.config
        .electionChannelName;
    }

    if (targetCustomName) {
      const originName = await electionRepository.getChannelOriginName(guild.id, forumId);
      if (!originName) {
        await electionRepository.saveChannelOriginName(guild.id, forumId, forumChannel.name);
      }

      if (forumChannel.name !== targetCustomName) {
        await forumChannel.setName(targetCustomName).catch((err) => {
          console.warn(`[ElectionService] 更新頻道名稱失敗 (${forumChannel.id}):`, err.message);
        });
      }
      return;
    }

    let currentChannelName = forumChannel.name;
    const savedOriginName = await electionRepository.getChannelOriginName(guild.id, forumId);
    if (savedOriginName) {
      if (currentChannelName !== savedOriginName) {
        try {
          await forumChannel.setName(savedOriginName);
          currentChannelName = savedOriginName;
          await electionRepository.deleteChannelOriginName(guild.id, forumId);
        } catch (err: any) {
          console.warn(`[ElectionService] 還原頻道原始名稱失敗 (${forumChannel.id}):`, err.message);
          return;
        }
      } else {
        await electionRepository.deleteChannelOriginName(guild.id, forumId);
      }
    }

    const statusRegex = /【(已结束|已結束|登记中|登記中|投票中)】/g;
    if (!statusRegex.test(currentChannelName)) {
      return;
    }

    let targetStatus: '【登记中】' | '【投票中】' | '【已结束】' = '【已结束】';
    if (hasVoting) {
      targetStatus = '【投票中】';
    } else if (hasRegistering) {
      targetStatus = '【登记中】';
    }

    const nextName = currentChannelName.replace(statusRegex, targetStatus);
    if (nextName !== currentChannelName) {
      await forumChannel.setName(nextName).catch((err) => {
        console.warn(`[ElectionService] 更新頻道名稱狀態失敗 (${forumChannel.id}):`, err.message);
      });
    }
  }

  /**
   * 取得文字頻道實例
   *
   * @param guild Discord 伺服器實例
   * @param channelId 文字頻道 ID
   * @returns 文字頻道實例或 null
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
   * @param guild Discord 伺服器實例
   * @param forumId 論壇頻道 ID
   * @returns 論壇頻道實例或 null
   */
  private async fetchForumChannel(guild: Guild, forumId: string): Promise<ForumChannel | null> {
    const ch = guild.channels.cache.get(forumId) || (await guild.channels.fetch(forumId).catch(() => null));
    if (ch && ch.type === ChannelType.GuildForum) {
      return ch as ForumChannel;
    }
    return null;
  }

  /**
   * 透過討論串條件反查所屬的進行中選舉專案與選舉名稱
   *
   * @param guildId 伺服器 ID
   * @param predicate 篩選目標選舉實例的條件函式
   * @returns 匹配的選舉專案與選舉名稱，找不到時回傳 null
   */
  private async findActiveElectionByThread(
    guildId: string,
    predicate: (state: IElectionInstanceState) => boolean
  ): Promise<{ project: IElectionProject; electionName: string } | null> {
    const projects = await electionRepository.getAllActiveProjects();
    for (const project of projects) {
      if (project.guildId !== guildId) continue;
      for (const [electionName, state] of Object.entries(project.elections)) {
        if (predicate(state)) {
          return { project, electionName };
        }
      }
    }
    return null;
  }

  /**
   * 檢查同名稱選舉專案是否仍處於進行中或未結案狀態 (防止誤覆蓋進行中的選舉資料)
   *
   * @param project 選舉專案實體
   * @returns true 表示仍在進行或未完成結案歸檔
   */
  private isProjectActiveOrIncomplete(project: IElectionProject | null): boolean {
    if (!project) return false;
    return Object.values(project.elections).some((s) => s.phase !== 'ended' || !s.resultAnnounced || !s.archived);
  }

  /**
   * /election 業務邏輯：建立/覆蓋或清除單一選舉模板設定
   *
   * @param dto 選舉配置參數 DTO
   * @param forumChannel 目標論壇頻道 (action 為 on 時提供)
   * @returns 設定結果 EmbedBuilder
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

    parseUtc8Timestamp('2026-01-01', dto.startTime);
    parseUtc8Timestamp('2026-01-01', dto.pollTime);

    const manageRoleIds = dto.manageRoleIds || [];
    if (manageRoleIds.length === 0) {
      throw new AppError('請至少指定一個選舉管理身分組 (manage_role)！', 400);
    }

    const cleanTag = dto.electionTag?.trim();
    if (cleanTag) {
      await this.ensureForumTag(forumChannel, [cleanTag], cleanTag);
    }

    const cleanElectionChannelName = dto.electionChannelName?.trim();
    const cleanPollChannelName = dto.pollChannelName?.trim();
    if (cleanElectionChannelName && cleanElectionChannelName.length > 100) {
      throw new AppError('election_channel_name 長度不可超過 100 字元！', 400);
    }
    if (cleanPollChannelName && cleanPollChannelName.length > 100) {
      throw new AppError('poll_channel_name 長度不可超過 100 字元！', 400);
    }

    const electorNumber = dto.electorNumber ?? dto.voting;
    if (electorNumber < 1 || electorNumber > 12) {
      throw new AppError('elector_number 必須介於 1 到 12 之間！', 400);
    }

    const configEntity: IElectionConfig = {
      guildId: dto.guildId,
      electionName: trimmedName,
      electionRoleId: dto.electionRoleId,
      pollRoleId: dto.pollRoleId,
      voting: dto.voting,
      electorNumber,
      electionChannelId: dto.electionChannelId,
      startTime: dto.startTime.trim(),
      electionDurationDays: dto.electionDurationDays,
      pollTime: dto.pollTime.trim(),
      pollDurationHours: dto.pollDurationHours,
      manageRoleIds,
      electionTag: cleanTag || undefined,
      electionChannelName: cleanElectionChannelName || undefined,
      pollChannelName: cleanPollChannelName || undefined,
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
        { name: '勝選人數 (elector_number)', value: `${configEntity.electorNumber ?? configEntity.voting} 位`, inline: true },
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
    if (configEntity.electionChannelName) {
      embed.addFields({ name: '登記階段頻道名稱', value: configEntity.electionChannelName, inline: true });
    }
    if (configEntity.pollChannelName) {
      embed.addFields({ name: '投票階段頻道名稱', value: configEntity.pollChannelName, inline: true });
    }

    return embed.setTimestamp();
  }

  /**
   * /election_file 業務邏輯：設定或關閉選舉記錄歸檔論壇頻道
   *
   * @param interaction Discord 互動事件
   * @param dto 歸檔頻道設定參數 DTO
   * @param forumChannel 目標論壇頻道
   * @returns 設定結果 EmbedBuilder
   */
  public async setupElectionFile(
    interaction: Interaction,
    dto: IElectionFileSetupDTO,
    forumChannel?: ForumChannel | null
  ): Promise<EmbedBuilder> {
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
   * @param focusedValue 使用者當前輸入字串
   * @returns Discord Autocomplete 選項陣列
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
   * @param params 指令參數物件
   * @returns 回應 Embed 與操作按鈕列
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
      eventImageUrl?: string | null;
      eventImageContentType?: string | null;
    }
  ): Promise<{ embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] }> {
    const projectName = params.projectName.trim();
    if (!projectName) {
      throw new AppError('選舉項目名稱 (election_name_project) 不可為空！', 400);
    }

    if (params.action === 'off') {
      const project = await electionRepository.getProject(params.guildId, projectName);
      if (!project) {
        throw new AppError(`找不到名為「${projectName}」的進行中或已排程選舉項目！`, 404);
      }

      const manageRoles = Array.from(new Set(Object.values(project.elections).flatMap((e) => e.config.manageRoleIds)));
      this.assertCanManageElection(interaction, manageRoles);

      for (const electionName of Object.keys(project.elections)) {
        DynamicTimerManager.cancel(`election:reg:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:poll_start:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:poll_end:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:announce:${params.guildId}:${projectName}:${electionName}`);
        DynamicTimerManager.cancel(`election:archive:${params.guildId}:${projectName}:${electionName}`);
      }

      const affectedForumIds = Array.from(new Set(Object.values(project.elections).map((e) => e.config.electionChannelId)));

      await electionRepository.deleteProject(params.guildId, projectName);

      if (interaction.guild) {
        if (project.scheduledEventId) {
          await interaction.guild.scheduledEvents.delete(project.scheduledEventId).catch(() => {});
        }
        for (const forumId of affectedForumIds) {
          await this.syncForumChannelAggregateStatus(interaction.guild, forumId);
        }
      }

      return {
        embed: new EmbedBuilder()
          .setTitle('選舉項目已終止並清除')
          .setColor(0xe74c3c)
          .setDescription(`已立即終止並清除選舉項目 **${projectName}** 的所有排程與活動。`)
          .setTimestamp(),
        components: [],
      };
    }

    // 檢查是否已存在進行中/未結案的同名專案，避免直接覆蓋舊資料
    const existingProject = await electionRepository.getProject(params.guildId, projectName);
    if (this.isProjectActiveOrIncomplete(existingProject)) {
      throw new AppError(
        `選舉項目「${projectName}」目前已存在且尚未完全結案，請更換項目名稱或先執行 /election_start action:off 終止！`,
        400
      );
    }

    if (!params.startDay || !params.announcementChannelId) {
      throw new AppError('開啟選舉項目時必須指定 start_day 與 announcement_channel！', 400);
    }

    parseUtc8Timestamp(params.startDay, '00:00');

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

    const supportedEventImageTypes = ['image/png', 'image/jpeg', 'image/webp'];
    if (
      params.eventImageUrl &&
      params.eventImageContentType &&
      !supportedEventImageTypes.includes(params.eventImageContentType.toLowerCase())
    ) {
      throw new AppError('event_image 僅支援 PNG、JPG/JPEG 或 WEBP 格式的圖片檔案！', 400);
    }

    const sessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const session: IElectionWizardSession = {
      sessionId,
      guildId: params.guildId,
      userId: params.userId,
      projectName,
      electionNames: chosenNames,
      startDay: params.startDay.trim(),
      announcementChannelId: params.announcementChannelId,
      eventImageUrl: params.eventImageUrl || undefined,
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
   * @param interaction 按鈕點擊交互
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
   * @param interaction Modal 表單提交交互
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
   * @param interaction 身分組多選選單交互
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
   *
   * @param interaction 按鈕或選單交互
   * @param session 精靈暫存狀態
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
   *
   * @param interaction 確認按鈕交互
   * @param session 精靈暫存狀態
   */
  private async finalizeWizardAndSchedule(interaction: ButtonInteraction, session: IElectionWizardSession): Promise<void> {
    // 雙重檢核同名進行中專案，防止併發建立覆蓋
    const existingProject = await electionRepository.getProject(session.guildId, session.projectName);
    if (this.isProjectActiveOrIncomplete(existingProject)) {
      throw new AppError(`選舉項目「${session.projectName}」已存在且尚未結案，請取消本次操作或更換項目名稱！`, 400);
    }

    const electionsMap: Record<string, IElectionInstanceState> = {};

    for (const electionName of session.electionNames) {
      const cfg = await electionRepository.getElectionConfig(session.guildId, electionName);
      if (!cfg) {
        throw new AppError(`選舉「${electionName}」配置已不存在，無法發起！`, 404);
      }

      const registrationStartAtMs = parseUtc8Timestamp(session.startDay, cfg.startTime, 0);
      const pollStartAtMs = parseUtc8Timestamp(session.startDay, cfg.pollTime, cfg.electionDurationDays);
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
      eventImageUrl: session.eventImageUrl,
      elections: electionsMap,
      createdAt: new Date().toISOString(),
    };

    let eventStatusText = '（未在伺服器環境中建立）';
    if (interaction.guild) {
      const electionStates = Object.values(electionsMap);
      const earliestRegStart = Math.min(...electionStates.map((s) => s.registrationStartAtMs));
      const latestPollEnd = Math.max(...electionStates.map((s) => s.pollEndAtMs));
      const scheduledStartTime = Math.max(earliestRegStart, Date.now() + 60 * 1000);
      const scheduledEndTime = Math.max(latestPollEnd, scheduledStartTime + 60 * 1000);
      const channelLinks = Array.from(new Set(electionStates.map((s) => `<#${s.config.electionChannelId}>`))).join('\n');

      try {
        const createdEvent = await interaction.guild.scheduledEvents.create({
          name: project.projectName.slice(0, 100),
          privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
          entityType: GuildScheduledEventEntityType.External,
          entityMetadata: { location: '請進入選舉類別' },
          scheduledStartTime,
          scheduledEndTime,
          description: channelLinks.slice(0, 1000),
          image: project.eventImageUrl || undefined,
        });
        project.scheduledEventId = createdEvent.id;
        eventStatusText = `已同步建立伺服器活動：[點擊查看活動](${createdEvent.url})`;
      } catch (err: any) {
        console.warn(`[ElectionService] 自動建立伺服器活動失敗 (${project.projectName}):`, err.message);
        eventStatusText = `自動建立伺服器活動失敗（請確認機器人具備「管理活動 (ManageEvents)」權限或封面圖片格式正確）：${err.message}`;
      }
    }

    await electionRepository.saveProject(project);
    await electionRepository.deleteWizardSession(session.sessionId);

    this.scheduleProjectTimers(interaction.client, project);
    await this.checkScheduledTransitions(interaction.client);

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle('🗳️ 選舉項目已正式排程啟動')
          .setColor(0x00ffcc)
          .setDescription(
            [
              `選舉項目 **${project.projectName}** 已成功建立！系統將依據各選舉設定的東八區時間自動執行公告、參選登記、投票開票與歸檔。`,
              '',
              `伺服器活動狀態：${eventStatusText}`,
            ].join('\n')
          )
          .setTimestamp(),
      ],
      components: [],
    });
  }

  /**
   * 為選舉專案註冊記憶體精準定時器 (重啟後由 Cron 輪詢自動補償銜接)
   *
   * @param client Discord 客戶端實例
   * @param project 選舉專案實體
   */
  private scheduleProjectTimers(client: Client, project: IElectionProject): void {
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
   * 定期巡檢並驅動所有進行中選舉專案的階段轉換 (包含重啟後 ended/tie_breaking 補償恢復)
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
            let startedRegistration = false;
            const startedPollChannelIds: string[] = [];
            const affectedForumIds = new Set<string>();

            for (const state of Object.values(project.elections)) {
              // 階段 1: scheduled -> registering
              if (state.phase === 'scheduled' && now >= state.registrationStartAtMs) {
                await this.enterRegistrationPhase(guild, project, state);
                startedRegistration = true;
                affectedForumIds.add(state.config.electionChannelId);
                modified = true;
              }

              // 階段 2: registering -> voting
              if (state.phase === 'registering' && now >= state.pollStartAtMs) {
                await this.enterVotingPhase(guild, project, state);
                if (!startedPollChannelIds.includes(state.config.electionChannelId)) {
                  startedPollChannelIds.push(state.config.electionChannelId);
                }
                affectedForumIds.add(state.config.electionChannelId);
                modified = true;
              }

              // 階段 3: voting -> conclude (ended or tie_breaking)
              if (state.phase === 'voting' && now >= state.pollEndAtMs) {
                await this.concludeVotingPhase(client, guild, project, state);
                affectedForumIds.add(state.config.electionChannelId);
                modified = true;
              }

              // 階段 3.5: tie_breaking 逾時保護 (24 小時未全員同意則自動隨機抽籤)
              if (state.phase === 'tie_breaking' && state.drawDeadlineAtMs && now >= state.drawDeadlineAtMs) {
                await this.executeTieBreakerDraw(client, guild, project, state, true);
                modified = true;
              }

              // 階段 4: ended 後續結果公告與歸檔重啟補償檢查
              if (state.phase === 'ended') {
                const endedAt = state.endedAtMs || state.pollEndAtMs;
                if (!state.resultAnnounced && now >= endedAt + ANNOUNCE_DELAY_MS) {
                  await this.executeResultAnnouncementAndRoleUpdate(guild, project, state);
                  modified = true;
                }
                if (state.resultAnnounced && !state.archived && now >= endedAt + ARCHIVE_DELAY_MS) {
                  await this.executeElectionArchive(guild, project, state);
                  modified = true;
                }
              }
            }

            if (startedRegistration) {
              await this.sendRegistrationAnnouncement(guild, project);
            }

            if (startedPollChannelIds.length > 0) {
              await this.sendVotingStartAnnouncement(guild, project, startedPollChannelIds);
            }

            if (modified) {
              await electionRepository.saveProject(project);
            }

            // 在 project 已寫回後再聚合刷新受影響論壇頻道的狀態標記
            if (affectedForumIds.size > 0) {
              const latestProjects = (await electionRepository.getAllActiveProjects()).filter((p) => p.guildId === guild.id);
              for (const forumId of affectedForumIds) {
                await this.syncForumChannelAggregateStatus(guild, forumId, latestProjects);
              }
            }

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
   *
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   */
  private async sendRegistrationAnnouncement(guild: Guild, project: IElectionProject): Promise<void> {
    const channel = await this.fetchTextChannel(guild, project.announcementChannelId);
    if (!channel || !('send' in channel)) return;

    const pingText = project.pingRoleIds.map((id) => `<@&${id}>`).join(' ');
    const content = [pingText, project.announcementContent].filter(Boolean).join('\n');

    if (content) {
      for (const chunk of chunkLines(content.split('\n'), 1900)) {
        await channel.send({ content: chunk }).catch((err) => {
          console.warn('[ElectionService] 發送選舉發起公告失敗:', err.message);
        });
      }
    }
  }

  /**
   * 進入登記階段：建立並永久鎖定公告帖
   *
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private async enterRegistrationPhase(guild: Guild, project: IElectionProject, state: IElectionInstanceState): Promise<void> {
    state.phase = 'registering';

    const forumChannel = await this.fetchForumChannel(guild, state.config.electionChannelId);
    if (!forumChannel) return;

    const announceTagId = await this.ensureForumTag(forumChannel, ['公告'], '公告');
    const customTitle = project.postTitle.trim();
    const isSingleElection = Object.keys(project.elections).length === 1;
    const threadTitle = isSingleElection
      ? customTitle || `${state.config.electionName} 公告`
      : customTitle && !customTitle.includes(state.config.electionName)
        ? `${state.config.electionName} - ${customTitle}`
        : `${state.config.electionName} 公告`;

    const postContent = project.postContent || `${state.config.electionName} 選舉已開始登記。`;
    const bodyChunks = chunkLines(postContent.split('\n'), 1900);

    try {
      const postThread = await forumChannel.threads.create({
        name: threadTitle.slice(0, 100),
        message: { content: bodyChunks[0] || `${state.config.electionName} 選舉已開始登記。` },
        appliedTags: announceTagId ? [announceTagId] : undefined,
      });

      for (const extraChunk of bodyChunks.slice(1)) {
        await postThread.send(extraChunk).catch(() => {});
      }

      state.announcementThreadId = postThread.id;
      await postThread.setLocked(true).catch(() => {});
    } catch (err: any) {
      console.error(`[ElectionService] 建立論壇公告帖失敗 (${state.config.electionName}):`, err.message);
    }
  }

  /**
   * 查詢指定論壇頻道內目前處於登記中 (registering) 的所有選舉實例
   *
   * @param guildId 伺服器 ID
   * @param forumId 論壇頻道 ID
   * @returns 登記中選舉實例陣列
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
   * 非同步查詢論壇 availableTags 並比對匹配選舉
   *
   * @param thread 目標討論串實例
   * @param preloadedList 已預載之登記中選舉清單 (可選，避免重複查詢 Redis)
   * @returns 匹配的選舉專案與選舉名稱，未命中時回傳 null
   */
  private async resolveMatchingElectionForThread(
    thread: AnyThreadChannel,
    preloadedList?: Array<{ project: IElectionProject; electionName: string; state: IElectionInstanceState }>
  ): Promise<{
    project: IElectionProject;
    electionName: string;
    state: IElectionInstanceState;
  } | null> {
    if (!thread.parentId || !thread.guildId) return null;

    const list = preloadedList || (await this.findRegisteringElectionsInForum(thread.guildId, thread.parentId));
    if (list.length === 0) return null;

    // 防止同貼文已在同論壇其他選舉登記過
    const alreadyRegisteredElsewhere = list.some(({ state }) => state.candidates.some((c) => c.threadId === thread.id));
    if (alreadyRegisteredElsewhere) {
      return null;
    }

    if (list.length === 1 && !list[0].state.config.electionTag) {
      return list[0];
    }

    const forumChannel = await this.fetchForumChannel(thread.guild, thread.parentId);
    if (!forumChannel) return null;

    const appliedIds = thread.appliedTags || [];
    for (const item of list) {
      const tagName = item.state.config.electionTag;
      if (!tagName) continue;

      const matchedTag = forumChannel.availableTags.find((t) => appliedIds.includes(t.id) && t.name === tagName);
      if (matchedTag) {
        return item;
      }
    }

    const untaggedFallback = list.find((l) => !l.state.config.electionTag);
    if (untaggedFallback && list.every((l) => !l.state.config.electionTag)) {
      return untaggedFallback;
    }

    return null;
  }

  /**
   * 執行候選人自動登記並發送「撤銷登記」按鈕
   *
   * @param thread 參選討論串實例
   * @param projectName 選舉項目名稱
   * @param electionName 選舉名稱
   */
  private async registerCandidateFromThread(thread: AnyThreadChannel, projectName: string, electionName: string): Promise<void> {
    const lockKey = RedisKeys.Lock.electionTransition(`${thread.guildId}:${projectName}`);
    await lockService
      .runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
        const project = await electionRepository.getProject(thread.guildId, projectName);
        if (!project) return;

        const state = project.elections[electionName];
        if (!state || state.phase !== 'registering') return;

        // 防止同專案同頻道內其他選舉重複登記同一貼文
        const allProjects = await electionRepository.getAllActiveProjects();
        const duplicateInForum = allProjects.some(
          (p) =>
            p.guildId === thread.guildId &&
            Object.values(p.elections).some(
              (s) =>
                s.config.electionChannelId === state.config.electionChannelId &&
                s.candidates.some((c) => c.threadId === thread.id)
            )
        );
        if (duplicateInForum) return;

        let ownerId: string | null = thread.ownerId || null;
        if (!ownerId) {
          const starter = await thread.fetchStarterMessage().catch(() => null);
          ownerId = starter?.author?.id || null;
        }
        if (!ownerId) return;

        const member = await thread.guild.members.fetch(ownerId).catch(() => null);
        if (!member || member.user.bot) return;

        if (!member.roles.cache.has(state.config.pollRoleId)) {
          await thread
            .send(`<@${ownerId}> 您尚未擁有參選與投票身分組 <@&${state.config.pollRoleId}>，無法自動登記為候選人。`)
            .catch(() => {});
          return;
        }

        if (state.candidates.some((c) => c.threadId === thread.id && c.withdrawn)) {
          return;
        }

        if (state.candidates.some((c) => c.userId === ownerId && !c.withdrawn)) {
          await thread.send(`<@${ownerId}> 您已在本場選舉「${electionName}」登記為候選人，無需重複登記。`).catch(() => {});
          return;
        }

        const candidateNumber = Math.max(0, ...state.candidates.map((c) => c.candidateNumber)) + 1;
        const candidate: IElectionCandidate = {
          candidateNumber,
          userId: ownerId,
          username: member.user.username,
          displayName: member.displayName,
          threadId: thread.id,
          threadUrl: thread.url,
          withdrawn: false,
        };

        const chineseNum = toChineseNumber(candidateNumber);
        const withdrawRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`election_withdraw:${candidateNumber}`)
            .setLabel('撤销登记')
            .setStyle(ButtonStyle.Danger)
        );

        const regMsg = await thread.send({
          content: `已自动登记为第${chineseNum}号候选人（${electionName}）`,
          components: [withdrawRow],
        });
        candidate.registrationMessageId = regMsg.id;

        state.candidates.push(candidate);
        await electionRepository.saveProject(project);
      })
      .catch((err) => {
        console.error(`[ElectionService] 自動登記候選人失敗 (${thread.id}):`, err.message);
      });
  }

  /**
   * 取得討論串發文者 User ID
   *
   * @param thread 目標討論串
   */
  private async resolveThreadOwnerId(thread: AnyThreadChannel): Promise<string | null> {
    if (thread.ownerId) return thread.ownerId;
    const starter = await thread.fetchStarterMessage().catch(() => null);
    return starter?.author?.id || null;
  }

  /**
   * 發送標籤提醒訊息並記錄待清理的訊息 ID（確保同類型提醒僅發送一次）
   *
   * @param thread 目標討論串
   * @param projectName 選舉項目名稱
   * @param electionName 選舉名稱
   * @param reminderType 提醒類型 (initial: 初次無標籤/多標籤 ; removed: 中途摘除標籤)
   * @param content 提醒內容
   */
  private async sendThreadTagReminder(
    thread: AnyThreadChannel,
    projectName: string,
    electionName: string,
    reminderType: 'initial' | 'removed',
    content: string
  ): Promise<void> {
    if (!thread.guildId) return;
    const lockKey = RedisKeys.Lock.electionTransition(`${thread.guildId}:${projectName}`);
    await lockService
      .runWithLock({ lockKey, ttlMs: 5000, releaseOnSuccess: true }, async () => {
        const project = await electionRepository.getProject(thread.guildId, projectName);
        if (!project) return;
        const state = project.elections[electionName];
        if (!state || state.phase !== 'registering') return;

        if (reminderType === 'initial') {
          if (state.remindedThreadIds.includes(thread.id)) return;
          state.remindedThreadIds.push(thread.id);
        } else {
          state.removedTagRemindedThreadIds = state.removedTagRemindedThreadIds || [];
          if (state.removedTagRemindedThreadIds.includes(thread.id)) return;
          state.removedTagRemindedThreadIds.push(thread.id);
        }

        const sentMsg = await thread.send({ content }).catch(() => null);
        if (sentMsg) {
          state.pendingReminderMessages = state.pendingReminderMessages || {};
          state.pendingReminderMessages[thread.id] = state.pendingReminderMessages[thread.id] || [];
          state.pendingReminderMessages[thread.id].push(sentMsg.id);
        }
        await electionRepository.saveProject(project);
      })
      .catch(() => {});
  }

  /**
   * 取得論壇頻道內符合登記中選舉設定的標籤 ID 集合
   *
   * @param guild Discord 伺服器實例
   * @param forumId 論壇頻道 ID
   * @param taggedOptions 登記中選舉設定的標籤名稱陣列
   */
  private async getElectionTagIdsInForum(guild: Guild, forumId: string, taggedOptions: string[]): Promise<Set<string>> {
    if (taggedOptions.length === 0) return new Set();
    const forumChannel = await this.fetchForumChannel(guild, forumId);
    if (!forumChannel) return new Set();
    return new Set(forumChannel.availableTags.filter((t) => taggedOptions.includes(t.name)).map((t) => t.id));
  }

  /**
   * 處理論壇新貼文建立事件 (參選帖自動登記或無標籤/多標籤一次提醒)
   *
   * @param thread 新建之論壇討論串
   */
  public async processNewCandidateThread(thread: AnyThreadChannel): Promise<void> {
    if (!thread.parentId || !thread.guildId) return;

    const list = await this.findRegisteringElectionsInForum(thread.guildId, thread.parentId);
    if (list.length === 0) return;

    const isSystemPost = list.some(({ state }) => state.announcementThreadId === thread.id || state.voteThreadId === thread.id);
    if (isSystemPost) return;

    const ownerId = await this.resolveThreadOwnerId(thread);
    if (ownerId && ownerId === thread.client.user?.id) return;

    const appliedTags = thread.appliedTags || [];
    const taggedOptions = list.map((l) => l.state.config.electionTag).filter((t): t is string => Boolean(t));
    const electionTagIds = await this.getElectionTagIdsInForum(thread.guild, thread.parentId, taggedOptions);
    const appliedElectionTags = appliedTags.filter((id) => electionTagIds.has(id));

    // 規則 4：一開始有多個選舉標籤，於第一則評論進行一次艾特提醒，直到移除到只剩一個選舉標籤才自動登記
    if (appliedElectionTags.length > 1 && taggedOptions.length > 0) {
      if (ownerId) {
        await this.sendThreadTagReminder(
          thread,
          list[0].project.projectName,
          list[0].electionName,
          'initial',
          `<@${ownerId}> 您選擇了多個選舉標籤！請移除多餘標籤並僅保留一個選舉標籤（**${taggedOptions.join(' / ')}**），完成後系統將自動為您完成候選人登記。`
        );
      }
      return;
    }

    const matched = await this.resolveMatchingElectionForThread(thread, list);
    if (matched) {
      DynamicTimerManager.schedule(`election:cand:${thread.id}`, new Date(Date.now() + 10000), async () => {
        await this.registerCandidateFromThread(thread, matched.project.projectName, matched.electionName);
      });
      return;
    }

    // 規則 1：沒有選擇標籤，於第一則評論進行一次艾特提醒
    if (taggedOptions.length > 0 && ownerId) {
      await this.sendThreadTagReminder(
        thread,
        list[0].project.projectName,
        list[0].electionName,
        'initial',
        `<@${ownerId}> 您尚未選擇對應的選舉標籤！請為本貼文加上標籤：**${taggedOptions.join(' / ')}**，添加後 1 秒內系統將自動為您完成候選人登記。`
      );
    }
  }

  /**
   * 上鎖並移除尚未退選候選人之登記紀錄與原登記通知訊息
   *
   * @param thread 候選人參選討論串
   * @param projectName 選舉項目名稱
   * @param electionName 選舉名稱
   */
  private async removePendingCandidateRegistration(
    thread: AnyThreadChannel,
    projectName: string,
    electionName: string
  ): Promise<void> {
    if (!thread.guildId) return;
    const lockKey = RedisKeys.Lock.electionTransition(`${thread.guildId}:${projectName}`);
    await lockService
      .runWithLock({ lockKey, ttlMs: 5000, releaseOnSuccess: true }, async () => {
        const project = await electionRepository.getProject(thread.guildId, projectName);
        if (!project) return;
        const state = project.elections[electionName];
        if (!state || state.phase !== 'registering') return;
        const targetCandidate = state.candidates.find((c) => c.threadId === thread.id);
        if (!targetCandidate || targetCandidate.withdrawn) return;

        if (targetCandidate.registrationMessageId) {
          await thread.messages.delete(targetCandidate.registrationMessageId).catch(() => {});
        }
        state.candidates = state.candidates.filter((c) => c.threadId !== thread.id);
        await electionRepository.saveProject(project);
      })
      .catch(() => {});
  }

  /**
   * 處理論壇貼文標籤更新事件 (支援補選標籤自動登記、多標籤保留新標籤、與中途摘除標籤二次提醒)
   *
   * @param oldThread 更新前的討論串
   * @param newThread 更新後的討論串
   */
  public async processUpdatedCandidateThread(oldThread: AnyThreadChannel, newThread: AnyThreadChannel): Promise<void> {
    if (!newThread.parentId || !newThread.guildId) return;

    const oldTags = oldThread.appliedTags || [];
    const newTags = newThread.appliedTags || [];
    const tagsChanged =
      oldTags.length !== newTags.length ||
      newTags.some((id) => !oldTags.includes(id)) ||
      oldTags.some((id) => !newTags.includes(id));
    if (!tagsChanged) return;

    const list = await this.findRegisteringElectionsInForum(newThread.guildId, newThread.parentId);
    if (list.length === 0) return;

    const isSystemPost = list.some(
      ({ state }) => state.announcementThreadId === newThread.id || state.voteThreadId === newThread.id
    );
    if (isSystemPost) return;

    const taggedOptions = list.map((l) => l.state.config.electionTag).filter((t): t is string => Boolean(t));
    const electionTagIds = await this.getElectionTagIdsInForum(newThread.guild, newThread.parentId, taggedOptions);
    const oldElectionTags = oldTags.filter((id) => electionTagIds.has(id));
    const newElectionTags = newTags.filter((id) => electionTagIds.has(id));

    // 規則 3：僅在論壇選舉有設定 electionTag 且新增的標籤屬於選舉標籤時，才移除舊選舉標籤並保留新標籤
    if (taggedOptions.length > 0 && oldTags.length >= 1 && newTags.length > oldTags.length) {
      const addedElectionTags = newTags.filter((id) => !oldTags.includes(id) && electionTagIds.has(id));
      if (addedElectionTags.length > 0) {
        const keepElectionTag = addedElectionTags[addedElectionTags.length - 1];
        const nonElectionTags = newTags.filter((id) => !electionTagIds.has(id));
        await newThread.setAppliedTags([...nonElectionTags, keepElectionTag]).catch(() => {});
        return;
      }
    }

    // 檢查是否曾於本論壇登記中選舉登記過
    const registeredItem = list.find(({ state }) => state.candidates.some((c) => c.threadId === newThread.id));
    if (registeredItem) {
      const existingCandidate = registeredItem.state.candidates.find((c) => c.threadId === newThread.id);
      if (existingCandidate?.withdrawn) {
        // 已主動撤銷登記者，禁止透過拔/換標籤繞過「僅可撤銷一次」限制
        return;
      }
    }

    // 規則 2：中途摘掉了選舉標籤而沒選擇新的選舉標籤 (選舉標籤歸零)
    if (oldElectionTags.length > 0 && newElectionTags.length === 0 && taggedOptions.length > 0) {
      DynamicTimerManager.cancel(`election:cand:${newThread.id}`);

      if (registeredItem) {
        await this.removePendingCandidateRegistration(newThread, registeredItem.project.projectName, registeredItem.electionName);
      }

      const ownerId = await this.resolveThreadOwnerId(newThread);
      if (ownerId && ownerId !== newThread.client.user?.id) {
        await this.sendThreadTagReminder(
          newThread,
          list[0].project.projectName,
          list[0].electionName,
          'removed',
          `<@${ownerId}> 您移除了選舉標籤且尚未選擇新的標籤！請重新選擇標籤：**${taggedOptions.join(' / ')}**，否則登記時間結束後將視為無效參選人。`
        );
      }
      return;
    }

    // 若貼文已登記在某選舉，但標籤切換成其他選舉標籤時，先移除舊未退選登記再重新匹配
    if (registeredItem && taggedOptions.length > 0) {
      const forumChannel = await this.fetchForumChannel(newThread.guild, newThread.parentId);
      const oldTagName = registeredItem.state.config.electionTag;
      const stillMatchesOld =
        !oldTagName || Boolean(forumChannel?.availableTags.some((t) => newTags.includes(t.id) && t.name === oldTagName));

      if (!stillMatchesOld) {
        await this.removePendingCandidateRegistration(newThread, registeredItem.project.projectName, registeredItem.electionName);

        // 重新拉取最新登記中清單以匹配新標籤所屬選舉
        const refreshedList = await this.findRegisteringElectionsInForum(newThread.guildId, newThread.parentId);
        const newMatched = await this.resolveMatchingElectionForThread(newThread, refreshedList);
        if (newMatched) {
          DynamicTimerManager.schedule(`election:cand:${newThread.id}`, new Date(Date.now() + 1000), async () => {
            await this.registerCandidateFromThread(newThread, newMatched.project.projectName, newMatched.electionName);
          });
        }
        return;
      }
    }

    // 若仍有多個選舉標籤，暫不自動登記
    if (newElectionTags.length > 1 && taggedOptions.length > 0) {
      return;
    }

    const matched = await this.resolveMatchingElectionForThread(newThread, list);
    if (!matched) return;

    DynamicTimerManager.schedule(`election:cand:${newThread.id}`, new Date(Date.now() + 1000), async () => {
      await this.registerCandidateFromThread(newThread, matched.project.projectName, matched.electionName);
    });
  }

  /**
   * 處理「撤销登记」按鈕點擊 (專案分散式鎖保護，僅貼主本人與 manage_role 可點，只許撤銷一次)
   *
   * @param interaction 按鈕點擊交互
   */
  public async handleWithdrawButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const threadId = interaction.channelId;
    const candidateNumber = Number(interaction.customId.split(':')[1]);
    const guildId = interaction.guildId;
    if (!guildId || !threadId || Number.isNaN(candidateNumber)) {
      throw new AppError('無效的撤銷登記操作！', 400);
    }

    const found = await this.findActiveElectionByThread(guildId, (state) =>
      state.candidates.some((c) => c.threadId === threadId && c.candidateNumber === candidateNumber)
    );
    if (!found) {
      throw new AppError('找不到對應的候選人登記紀錄或該選舉已結束！', 404);
    }

    const lockKey = RedisKeys.Lock.electionTransition(`${guildId}:${found.project.projectName}`);
    await lockService.runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
      const project = await electionRepository.getProject(guildId, found.project.projectName);
      if (!project) {
        throw new AppError('選舉項目不存在！', 404);
      }

      const state = project.elections[found.electionName];
      if (!state || state.phase !== 'registering') {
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
      await electionRepository.saveProject(project);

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
          `第${toChineseNumber(candidateNumber)}号候选人 <@${candidate.userId}> 已由 <@${interaction.user.id}> 撤销登记。`
        );
      }

      await BaseResponse.send(interaction, '已成功撤銷候選人登記。', true);
    });
  }

  /**
   * 進入投票階段：建立並鎖定投票所貼文與選單/撤銷按鈕
   *
   * @param guild Discord 伺服器實例
   * @param project 所屬選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private async enterVotingPhase(guild: Guild, project: IElectionProject, state: IElectionInstanceState): Promise<void> {
    state.phase = 'voting';

    const forumChannel = await this.fetchForumChannel(guild, state.config.electionChannelId);
    if (!forumChannel) return;

    const voteTagId = await this.ensureForumTag(forumChannel, ['投开票所', '投開票所'], '投开票所');
    const activeCandidates = state.candidates.filter((c) => !c.withdrawn);
    const candidateLines =
      activeCandidates.length > 0
        ? activeCandidates.map((c) => `**[${toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl}) （${c.username}）**`)
        : ['（本次選舉尚無有效參選人）'];

    const initialChunks = chunkLines(candidateLines, 1900);

    try {
      const voteThread = await forumChannel.threads.create({
        name: `${state.config.electionName} 投票所`.slice(0, 100),
        message: { content: initialChunks[0] || '（本次選舉尚無有效參選人）' },
        appliedTags: voteTagId ? [voteTagId] : undefined,
      });

      for (const extraChunk of initialChunks.slice(1)) {
        await voteThread.send(extraChunk).catch(() => {});
      }

      state.voteThreadId = voteThread.id;

      if (activeCandidates.length > 0) {
        const pollEndUnix = Math.floor(state.pollEndAtMs / 1000);
        const headerLines: string[] = [];
        const bodyLines = activeCandidates.map((c) => `**[${toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})**`);
        const footerLines = [
          `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
          `⏱️ 期限为 <t:${pollEndUnix}:F> (<t:${pollEndUnix}:R>)`,
          `🔢 仅投给 ${state.config.voting} 位`,
          `胜选名额：${state.config.electorNumber ?? state.config.voting} 位`,
          `↩️ 允许改票`,
          `㊙️ 匿名投票`,
        ];

        const { description, extraFields } = buildEmbedSafeContent(headerLines, bodyLines, footerLines);
        const voteEmbed = new EmbedBuilder().setTitle('🗳️ 投票所').setDescription(description).setColor(0x5865f2).setTimestamp();
        if (extraFields.length > 0) {
          voteEmbed.addFields(extraFields);
        }

        // 每個 StringSelectMenu 上限 25 選項，獨立保留 ActionRow 給「无（撤销投票）」按鈕防止遭截斷
        const menuRows: Array<ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>> = [];
        const maxMenus = 4; // 保留最後第 5 列給撤銷投票按鈕
        for (let page = 0; page * 25 < activeCandidates.length && page < maxMenus; page++) {
          const slice = activeCandidates.slice(page * 25, (page + 1) * 25);
          const maxSelectable = Math.min(state.config.voting, slice.length);
          const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`election_vote:${page}`)
            .setPlaceholder(
              activeCandidates.length > 25
                ? `第 ${page + 1} 區候選人：最多選 ${maxSelectable} 位 (支援跨區合併)`
                : `請選擇最多 ${maxSelectable} 位候選人 (匿名投票)`
            )
            .setMinValues(activeCandidates.length > 25 ? 0 : 1)
            .setMaxValues(maxSelectable)
            .addOptions(
              slice.map((c) => ({
                label: `${toChineseNumber(c.candidateNumber)}号参选人（${c.displayName}）`.slice(0, 100),
                value: String(c.candidateNumber),
              }))
            );
          menuRows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu));
        }

        const clearRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId('election_vote_clear').setLabel('无（撤销投票）').setStyle(ButtonStyle.Secondary)
        );
        menuRows.push(clearRow);

        const sentMsg = await voteThread.send({
          embeds: [voteEmbed],
          components: menuRows,
        });
        state.voteMessageId = sentMsg.id;
      }

      await voteThread.setLocked(true).catch(() => {});
    } catch (err: any) {
      console.error(`[ElectionService] 建立投票所貼文失敗 (${state.config.electionName}):`, err.message);
    }

    await this.cleanupPendingReminderMessages(guild, project, state);
  }

  /**
   * 登記時間結束後清理無效參選人的標籤提醒訊息（支援同論壇多選舉延後一併清理）
   *
   * @param guild Discord 伺服器實例
   * @param currentProject 當前進行鎖定更新的選舉專案
   * @param currentState 剛進入投票階段的選舉實例狀態
   */
  private async cleanupPendingReminderMessages(
    guild: Guild,
    currentProject: IElectionProject,
    currentState: IElectionInstanceState
  ): Promise<void> {
    const allProjects = await electionRepository.getAllActiveProjects();
    const sameForumEntries: Array<{ project: IElectionProject; state: IElectionInstanceState }> = [];

    for (const p of allProjects) {
      if (p.guildId !== guild.id) continue;
      const targetProject = p.projectName === currentProject.projectName ? currentProject : p;
      for (const s of Object.values(targetProject.elections)) {
        if (s.config.electionChannelId === currentState.config.electionChannelId) {
          sameForumEntries.push({ project: targetProject, state: s });
        }
      }
    }

    const hasOtherRegistering = sameForumEntries.some((entry) => entry.state.phase === 'registering');
    if (hasOtherRegistering) {
      return;
    }

    const allValidThreadIds = new Set<string>();
    for (const entry of sameForumEntries) {
      for (const c of entry.state.candidates) {
        if (!c.withdrawn) {
          allValidThreadIds.add(c.threadId);
        }
      }
    }

    const modifiedExternalProjects = new Map<string, IElectionProject>();

    for (const entry of sameForumEntries) {
      const pending = entry.state.pendingReminderMessages;
      if (!pending || Object.keys(pending).length === 0) {
        entry.state.pendingReminderMessages = undefined;
        continue;
      }

      for (const [threadId, messageIds] of Object.entries(pending)) {
        if (allValidThreadIds.has(threadId)) continue;
        const thread = guild.channels.cache.get(threadId) || (await guild.channels.fetch(threadId).catch(() => null));
        if (thread && thread.isThread()) {
          for (const msgId of messageIds) {
            await thread.messages.delete(msgId).catch(() => {});
          }
        }
      }

      entry.state.pendingReminderMessages = undefined;
      if (entry.project.projectName !== currentProject.projectName) {
        modifiedExternalProjects.set(entry.project.projectName, entry.project);
      }
    }

    for (const extProject of modifiedExternalProjects.values()) {
      await electionRepository.saveProject(extProject);
    }
  }

  /**
   * 發送投票開始公告至 announcement_channel
   *
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param channelIds 本輪進入投票階段的論壇頻道 ID 清單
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
   * 在專案分散式鎖與選民資格驗證保護下執行投票操作 (供選票提交與撤銷投票共用)
   *
   * @param interaction 下拉選單或按鈕交互
   * @param callback 驗證通過且取得專案鎖後的投票狀態更新回呼
   */
  private async runWithVoteLock(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    callback: (project: IElectionProject, state: IElectionInstanceState) => Promise<void>
  ): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const guildId = interaction.guildId;
    const threadId = interaction.channelId;
    if (!guildId || !threadId) {
      throw new AppError('無效的投票操作環境！', 400);
    }

    const found = await this.findActiveElectionByThread(guildId, (state) => state.voteThreadId === threadId);
    if (!found) {
      throw new AppError('找不到對應的進行中投票所！', 404);
    }

    const lockKey = RedisKeys.Lock.electionTransition(`${guildId}:${found.project.projectName}`);
    await lockService.runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
      const project = await electionRepository.getProject(guildId, found.project.projectName);
      if (!project) {
        throw new AppError('選舉項目不存在！', 404);
      }

      const state = project.elections[found.electionName];
      if (!state || state.phase !== 'voting' || Date.now() >= state.pollEndAtMs) {
        throw new AppError('投票時間已結束！', 400);
      }

      PermissionGuard.requireRole(
        interaction,
        state.config.pollRoleId,
        `僅限擁有 <@&${state.config.pollRoleId}> 身分組的選民參與投票！`
      );

      await callback(project, state);
    });
  }

  /**
   * 處理匿名投票選單互動 (專案級分散式鎖保護防止選票覆蓋)
   *
   * @param interaction 字串下拉選單交互
   */
  public async handleVoteSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
    await this.runWithVoteLock(interaction, async (project, state) => {
      const pickedNumbers = interaction.values.map((v) => Number(v)).filter((n) => !Number.isNaN(n));
      const pageIndex = Number(interaction.customId.split(':')[1] || '0');
      const activeCandidates = state.candidates.filter((c) => !c.withdrawn);
      const currentPageNumbers = activeCandidates.slice(pageIndex * 25, (pageIndex + 1) * 25).map((c) => c.candidateNumber);

      const existingVotes = state.votes[interaction.user.id] || [];
      const mergedVotes = mergePagedBallot(existingVotes, currentPageNumbers, pickedNumbers, state.config.voting);

      if (mergedVotes.length === 0) {
        delete state.votes[interaction.user.id];
        await electionRepository.saveProject(project);
        await BaseResponse.send(interaction, '已清空您的投票選擇。', true);
        return;
      }

      state.votes[interaction.user.id] = mergedVotes;
      await electionRepository.saveProject(project);

      const chosenLabels = mergedVotes.map((num) => `${toChineseNumber(num)}号参选人`).join('、');
      await BaseResponse.send(interaction, `已完成匿名投票（可隨時改票）：您目前共選擇了 **${chosenLabels}**。`, true);
    });
  }

  /**
   * 處理獨立「无（撤销投票）」按鈕互動 (專案級分散式鎖保護)
   *
   * @param interaction 按鈕點擊交互
   */
  public async handleVoteClearButton(interaction: ButtonInteraction): Promise<void> {
    await this.runWithVoteLock(interaction, async (project, state) => {
      delete state.votes[interaction.user.id];
      await electionRepository.saveProject(project);
      await BaseResponse.send(interaction, '已成功撤銷您的所有投票選擇。', true);
    });
  }

  /**
   * 投票時間結束：解除投票帖鎖定、刷新投票 Embed、判定勝選或平票抽籤
   *
   * @param client Discord 客戶端實例
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private async concludeVotingPhase(
    client: Client,
    guild: Guild,
    project: IElectionProject,
    state: IElectionInstanceState
  ): Promise<void> {
    const { activeCandidates, counts, totalVotes } = tallyVotes(state);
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
              const { pct, bar } = buildProgressBar(v, totalVotes);
              return `**[${toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})**  ${v}票  •  ${pct}%\n\`${bar}\``;
            });

            const { description, extraFields } = buildEmbedSafeContent([`📊 总票数：${totalVotes}`], resultLines, [
              `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
              `⏱️ 期限为 <t:${pollEndUnix}:F>`,
              `🔢 仅投给 ${state.config.voting} 位`,
              `胜选名额：${state.config.electorNumber ?? state.config.voting} 位`,
              `↩️ 允许改票`,
              `㊙️ 匿名投票`,
            ]);

            const updatedEmbed = new EmbedBuilder()
              .setTitle('🗳️ 投票所')
              .setDescription(description)
              .setColor(0x57f287)
              .setTimestamp();
            if (extraFields.length > 0) {
              updatedEmbed.addFields(extraFields);
            }

            await voteMsg.edit({ embeds: [updatedEmbed], components: [] }).catch(() => {});
          }
        }
      }
    }

    if (activeCandidates.length === 0) {
      state.phase = 'ended';
      state.endedAtMs = Date.now();
      state.finalWinnerUserIds = [];
      this.scheduleResultAndArchive(client, project, state);
      return;
    }

    const electorSeats = state.config.electorNumber ?? state.config.voting;
    const resolution = resolveElectionWinners(activeCandidates, counts, electorSeats);

    if (resolution.tiedCandidates.length > 0) {
      state.phase = 'tie_breaking';
      state.confirmedWinnerNumbers = resolution.confirmedWinners.map((c) => c.candidateNumber);
      state.tiedCandidateNumbers = resolution.tiedCandidates.map((c) => c.candidateNumber);
      state.drawAgreedUserIds = [];
      state.drawDeadlineAtMs = Date.now() + DRAW_TIMEOUT_MS;

      if (state.voteThreadId) {
        const voteThread =
          guild.channels.cache.get(state.voteThreadId) || (await guild.channels.fetch(state.voteThreadId).catch(() => null));

        if (voteThread && voteThread.isThread()) {
          const mentionText = resolution.tiedCandidates.map((c) => `<@${c.userId}>`).join(' ');
          const deadlineUnix = Math.floor(state.drawDeadlineAtMs / 1000);
          const drawEmbed = new EmbedBuilder()
            .setTitle('⚖️ 平票抽籤通知')
            .setColor(0xfee75c)
            .setDescription(
              [
                `本次選舉在 ${resolution.cutoffVotes} 票處出現平票，以下候選人將依原候選人編號進行抽籤決定剩餘 ${resolution.remainingSeats} 席名額：`,
                ...resolution.tiedCandidates.map((c) => `• ${toChineseNumber(c.candidateNumber)}号候选人：<@${c.userId}>`),
                '',
                `請所有平票候選人點擊下方「同意抽签」按鈕，**必須全員同意**後系統將立即執行抽籤！`,
                `若至 <t:${deadlineUnix}:F> (<t:${deadlineUnix}:R>) 仍未全員確認，系統將自動執行隨機抽籤裁定。`,
                `目前同意進度：0 / ${resolution.tiedCandidates.length}`,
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

    state.phase = 'ended';
    state.endedAtMs = Date.now();
    state.finalWinnerUserIds = resolution.confirmedWinners.map((c) => c.userId);
    this.scheduleResultAndArchive(client, project, state);
  }

  /**
   * 執行密碼學無偏 Fisher-Yates 隨機抽籤並推動狀態進入 ended
   *
   * @param client Discord 客戶端實例
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   * @param isTimeoutAutoDraw 是否因超過 24 小時未全員同意而由排程自動裁定
   */
  private async executeTieBreakerDraw(
    client: Client,
    guild: Guild,
    project: IElectionProject,
    state: IElectionInstanceState,
    isTimeoutAutoDraw: boolean
  ): Promise<void> {
    const tiedNumbers = state.tiedCandidateNumbers || [];
    const tiedCandidates = state.candidates.filter((c) => tiedNumbers.includes(c.candidateNumber));
    const activeCount = state.candidates.filter((c) => !c.withdrawn).length;
    const electorSeats = state.config.electorNumber ?? state.config.voting;
    const seats = Math.min(electorSeats, activeCount);
    const remainingSeats = Math.max(1, seats - (state.confirmedWinnerNumbers?.length || 0));

    const shuffled = fisherYatesShuffle(tiedCandidates);
    const drawnWinners = shuffled.slice(0, remainingSeats);

    const confirmedUsers = state.candidates
      .filter((c) => (state.confirmedWinnerNumbers || []).includes(c.candidateNumber))
      .map((c) => c.userId);

    state.finalWinnerUserIds = [...confirmedUsers, ...drawnWinners.map((c) => c.userId)];
    state.phase = 'ended';
    state.endedAtMs = Date.now();

    if (state.voteThreadId && state.drawMessageId) {
      const voteThread =
        guild.channels.cache.get(state.voteThreadId) || (await guild.channels.fetch(state.voteThreadId).catch(() => null));
      if (voteThread && voteThread.isThread()) {
        const drawMsg = await voteThread.messages.fetch(state.drawMessageId).catch(() => null);
        if (drawMsg) {
          const resultEmbed = new EmbedBuilder()
            .setTitle('⚖️ 平票抽籤結果已出爐')
            .setColor(0x57f287)
            .setDescription(
              [
                isTimeoutAutoDraw
                  ? '平票抽籤已達 24 小時確認截止時間，系統已自動執行無偏隨機抽籤，最終中籤名單如下：'
                  : '所有平票候選人皆已同意抽籤，最終中籤名單如下：',
                ...drawnWinners.map((c) => `• ${toChineseNumber(c.candidateNumber)}号候选人 <@${c.userId}> 中籤勝出`),
              ].join('\n')
            )
            .setTimestamp();
          await drawMsg.edit({ embeds: [resultEmbed], components: [] }).catch(() => {});
        }
      }
    }

    this.scheduleResultAndArchive(client, project, state);
  }

  /**
   * 處理「同意抽签」按鈕互動 (使用專案鎖 + 含 guildId 鎖 Key 防跨服撞鎖)
   *
   * @param interaction 按鈕點擊交互
   */
  public async handleDrawAgreeButton(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ ephemeral: true });

    const guildId = interaction.guildId;
    const threadId = interaction.channelId;
    if (!guildId || !threadId) {
      throw new AppError('無效的抽籤操作環境！', 400);
    }

    const found = await this.findActiveElectionByThread(
      guildId,
      (state) => state.voteThreadId === threadId && state.phase === 'tie_breaking'
    );
    if (!found) {
      throw new AppError('找不到進行中的平票抽籤！', 404);
    }

    const lockKey = RedisKeys.Lock.electionTransition(`${guildId}:${found.project.projectName}`);
    await lockService.runWithLock({ lockKey, ttlMs: 10000, releaseOnSuccess: true }, async () => {
      const project = await electionRepository.getProject(guildId, found.project.projectName);
      if (!project) return;
      const state = project.elections[found.electionName];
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

      if (agreed.length < tiedCandidates.length) {
        await electionRepository.saveProject(project);

        if (state.drawMessageId && interaction.channel && 'messages' in interaction.channel) {
          const drawMsg = await interaction.channel.messages.fetch(state.drawMessageId).catch(() => null);
          if (drawMsg) {
            const electorSeats = state.config.electorNumber ?? state.config.voting;
            const seats = Math.min(electorSeats, state.candidates.filter((c) => !c.withdrawn).length);
            const remainingSeats = seats - (state.confirmedWinnerNumbers?.length || 0);
            const updatedEmbed = new EmbedBuilder()
              .setTitle('⚖️ 平票抽籤通知')
              .setColor(0xfee75c)
              .setDescription(
                [
                  `以下候選人將依原候選人編號進行抽籤決定剩餘 ${remainingSeats} 席名額：`,
                  ...tiedCandidates.map(
                    (c) =>
                      `• ${toChineseNumber(c.candidateNumber)}号候选人：<@${c.userId}> (${agreed.includes(c.userId) ? '已同意' : '等待中'})`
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

      const guild = interaction.guild;
      if (!guild) {
        throw new AppError('無法取得伺服器資訊！', 400);
      }

      await this.executeTieBreakerDraw(interaction.client, guild, project, state, false);
      await electionRepository.saveProject(project);
      await BaseResponse.send(interaction, '全員已同意，抽籤結果已公布！', true);
    });
  }

  /**
   * 排程 15 秒後發布結果公告與替換身分組，以及 5 分鐘後進行 /election_file 歸檔
   * (同時具備 Cron 補償機制以防止機器人重啟後任務遺失)
   *
   * @param client Discord 客戶端實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private scheduleResultAndArchive(client: Client, project: IElectionProject, state: IElectionInstanceState): void {
    const eName = state.config.electionName;
    const endedAt = state.endedAtMs || Date.now();

    DynamicTimerManager.schedule(
      `election:announce:${project.guildId}:${project.projectName}:${eName}`,
      new Date(endedAt + ANNOUNCE_DELAY_MS),
      async () => {
        await this.checkScheduledTransitions(client);
      }
    );

    DynamicTimerManager.schedule(
      `election:archive:${project.guildId}:${project.projectName}:${eName}`,
      new Date(endedAt + ARCHIVE_DELAY_MS),
      async () => {
        await this.checkScheduledTransitions(client);
      }
    );
  }

  /**
   * 15 秒後執行：發送選舉結果文字公告 + 批次清除原 election_role 成員並賦予勝選者
   *
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private async executeResultAnnouncementAndRoleUpdate(
    guild: Guild,
    project: IElectionProject,
    state: IElectionInstanceState
  ): Promise<void> {
    if (state.resultAnnounced) return;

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

    if (winnerIds.length > 0) {
      try {
        const members = await discordRepository.getGuildMembers(guild);
        const roleId = state.config.electionRoleId;
        const electionName = state.config.electionName;

        const membersToRemove = Array.from(members.values()).filter(
          (m) => m.roles.cache.has(roleId) && !winnerIds.includes(m.id)
        );

        for (let i = 0; i < membersToRemove.length; i += ROLE_UPDATE_BATCH_SIZE) {
          const batch = membersToRemove.slice(i, i + ROLE_UPDATE_BATCH_SIZE);
          await Promise.all(
            batch.map((member) =>
              member.roles.remove(roleId, `選舉「${electionName}」結束，卸任清除`).catch((err) => {
                console.warn(`[ElectionService] 移除卸任成員身分組失敗 (userId=${member.id}, roleId=${roleId}):`, err.message);
              })
            )
          );
        }

        await Promise.all(
          winnerIds.map(async (winnerId) => {
            const winnerMember = members.get(winnerId) || (await guild.members.fetch(winnerId).catch(() => null));
            if (winnerMember && !winnerMember.roles.cache.has(roleId)) {
              await winnerMember.roles.add(roleId, `選舉「${electionName}」勝選就任`).catch((err) => {
                console.warn(`[ElectionService] 賦予勝選成員身分組失敗 (userId=${winnerId}, roleId=${roleId}):`, err.message);
              });
            }
          })
        );
      } catch (err: any) {
        console.error(`[ElectionService] 替換勝選身分組失敗 (${state.config.electionName}):`, err.message);
      }
    }

    state.resultAnnounced = true;
  }

  /**
   * 5 分鐘後執行：在 /election_file 指定論壇頻道建立歷史記錄貼文與第一則開票統計 Embed 評論
   *
   * @param guild Discord 伺服器實例
   * @param project 選舉專案實體
   * @param state 單一選舉執行狀態
   */
  private async executeElectionArchive(guild: Guild, project: IElectionProject, state: IElectionInstanceState): Promise<void> {
    if (state.archived) return;

    const electionName = state.config.electionName;
    const fileConfig = await electionRepository.getFileConfig(project.guildId);
    if (!fileConfig || !fileConfig.enabled) {
      state.archived = true;
      return;
    }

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
        ? activeCandidates.map((c) => `[${toChineseNumber(c.candidateNumber)}号参选人](${c.threadUrl})`)
        : ['无'];

    const withdrawnLines =
      withdrawnCandidates.length > 0
        ? withdrawnCandidates.map((c) => `[${toChineseNumber(c.candidateNumber)}号退选人](${c.threadUrl})`)
        : ['无'];

    const allInfoFields: Array<{ name: string; value: string; inline: boolean }> = [
      { name: '登记日期开始', value: `<t:${regStartUnix}:F>`, inline: true },
      { name: '登记日期结束', value: `<t:${regEndUnix}:F>`, inline: true },
      { name: '投票日期开始', value: `<t:${pollStartUnix}:F>`, inline: true },
      { name: '投票日期结束', value: `<t:${pollEndUnix}:F>`, inline: true },
      { name: '选举身份组', value: `<@&${state.config.electionRoleId}>`, inline: true },
      { name: '投票身份组', value: `<@&${state.config.pollRoleId}>`, inline: true },
    ];

    const activeChunks = chunkLines(activeLines, 1000);
    activeChunks.forEach((chunk, idx) => {
      allInfoFields.push({
        name: idx === 0 ? '参选人' : `参选人 (续 ${idx + 1})`,
        value: chunk,
        inline: false,
      });
    });

    const withdrawnChunks = chunkLines(withdrawnLines, 1000);
    withdrawnChunks.forEach((chunk, idx) => {
      allInfoFields.push({
        name: idx === 0 ? '退出选举的参选人' : `退出选举的参选人 (续 ${idx + 1})`,
        value: chunk,
        inline: false,
      });
    });

    const baseTitle = `${project.projectName} - ${electionName} 选举记录`;
    const infoEmbeds: EmbedBuilder[] = [];
    let currentFields: Array<{ name: string; value: string; inline: boolean }> = [];
    let currentChars = baseTitle.length;

    for (const field of allInfoFields) {
      const fieldChars = field.name.length + field.value.length;
      if (currentFields.length >= 25 || (currentFields.length > 0 && currentChars + fieldChars > 5500)) {
        const nextTitle = infoEmbeds.length === 0 ? baseTitle : `${baseTitle} (续 ${infoEmbeds.length + 1})`;
        infoEmbeds.push(
          new EmbedBuilder().setTitle(nextTitle.slice(0, 256)).setColor(0x00ffcc).addFields(currentFields).setTimestamp()
        );
        currentFields = [];
        currentChars = baseTitle.length + 10;
      }
      currentFields.push(field);
      currentChars += fieldChars;
    }

    if (currentFields.length > 0) {
      const nextTitle = infoEmbeds.length === 0 ? baseTitle : `${baseTitle} (续 ${infoEmbeds.length + 1})`;
      infoEmbeds.push(
        new EmbedBuilder().setTitle(nextTitle.slice(0, 256)).setColor(0x00ffcc).addFields(currentFields).setTimestamp()
      );
    }

    try {
      const archiveThread = await archiveForum.threads.create({
        name: `${project.projectName} ${electionName} 记录`.slice(0, 100),
        message: { embeds: [infoEmbeds[0]] },
      });

      for (const extraInfoEmbed of infoEmbeds.slice(1)) {
        await archiveThread.send({ embeds: [extraInfoEmbed] }).catch(() => {});
      }

      const { counts, totalVotes } = tallyVotes(state);
      const statLines = activeCandidates.map((c) => {
        const v = counts.get(c.candidateNumber) || 0;
        const { pct, bar } = buildProgressBar(v, totalVotes);
        return `**${toChineseNumber(c.candidateNumber)}号参选人（${c.displayName}）**${v}票  •  ${pct}%\n\`${bar}\``;
      });

      const { description, extraFields } = buildEmbedSafeContent([], statLines.length > 0 ? statLines : ['（無有效候選人）'], [
        `📥 仅限 <@&${state.config.pollRoleId}> 投票`,
        `⏱️ 期限为 <t:${pollEndUnix}:F>`,
        `🔢 仅投给 ${state.config.voting} 位`,
        `胜选名额：${state.config.electorNumber ?? state.config.voting} 位`,
        `↩️ 允许改票`,
        `㊙️ 匿名投票`,
      ]);

      const archiveEmbed = new EmbedBuilder()
        .setTitle(`📊 投票总计：${totalVotes}票`)
        .setColor(0x00ffcc)
        .setDescription(description)
        .setTimestamp();
      if (extraFields.length > 0) {
        archiveEmbed.addFields(extraFields);
      }

      const voterListRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('election_voters_view').setLabel('查看投票列表').setStyle(ButtonStyle.Secondary)
      );

      await archiveThread.send({ embeds: [archiveEmbed], components: [voterListRow] });
      await electionRepository.saveArchiveThreadMapping(archiveThread.id, {
        guildId: project.guildId,
        projectName: project.projectName,
        electionName,
      });
      state.archived = true;
    } catch (err: any) {
      console.error(`[ElectionService] 建立選舉歸檔貼文失敗 (${electionName}):`, err.message);
    }
  }

  /**
   * 組裝投票列表嵌入內容與翻頁按鈕列
   *
   * @param state 單一選舉執行狀態
   * @param requestedPage 目標頁碼 (0-based)
   * @returns Embed 與按鈕元件列
   */
  private buildVoterListPayload(
    state: IElectionInstanceState,
    requestedPage: number
  ): { embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] } {
    const activeCandidates = state.candidates.filter((c) => !c.withdrawn);
    const pages = buildVoterListPages(activeCandidates, state.votes);
    const totalPages = pages.length;
    const safePage = Math.max(0, Math.min(requestedPage, totalPages - 1));

    const embed = new EmbedBuilder().setTitle('投票列表').setColor(0x00ffcc).setDescription(pages[safePage]).setTimestamp();

    if (totalPages <= 1) {
      return { embed, components: [] };
    }

    embed.setFooter({ text: `第 ${safePage + 1} / ${totalPages} 页` });

    const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`election_voters_page:${safePage - 1}`)
        .setLabel('上一页')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage === 0),
      new ButtonBuilder()
        .setCustomId(`election_voters_page:${safePage + 1}`)
        .setLabel('下一页')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );

    return { embed, components: [navRow] };
  }

  /**
   * 處理 /election_file 歸檔貼文的「查看投票列表」與翻頁按鈕交互 (僅限管理身分組，僅自己可見)
   *
   * @param interaction Discord 按鈕交互事件
   */
  public async handleArchiveVotersButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.guildId || !interaction.channelId) {
      throw new AppError('無法識別伺服器或貼文頻道資訊！', 400);
    }

    const mapping = await electionRepository.getArchiveThreadMapping(interaction.channelId);
    if (!mapping) {
      throw new AppError('找不到此歸檔貼文對應的選舉資料，可能尚未完成索引或非有效歸檔貼文。', 404);
    }

    const project = await electionRepository.getProject(mapping.guildId, mapping.projectName);
    const state = project?.elections[mapping.electionName];
    if (!project || !state) {
      throw new AppError('找不到對應的選舉專案資料！', 404);
    }

    this.assertCanManageElection(interaction, state.config.manageRoleIds);

    const isPagination = interaction.customId.startsWith('election_voters_page:');
    const pageIndex = isPagination ? Number(interaction.customId.split(':')[1] || '0') : 0;
    const { embed, components } = this.buildVoterListPayload(state, Number.isNaN(pageIndex) ? 0 : pageIndex);

    if (isPagination) {
      await interaction.update({ embeds: [embed], components });
      return;
    }

    await BaseResponse.send(interaction, { embeds: [embed], components, ephemeral: true });
  }
}

export const electionService = new ElectionService();
