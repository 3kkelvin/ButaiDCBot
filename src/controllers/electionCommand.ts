import {
  ChannelType,
  ChatInputCommandInteraction,
  ForumChannel,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { ICommand } from '../utils/commands';
import { electionService } from '../services/electionService';
import { BaseResponse } from '../utils/baseResponse';
import { PermissionGuard } from '../utils/permissionGuard';
import { ElectionAction } from '../models/election/electionDTO';
import { AppError } from '../utils/appError';

/**
 * /election 表現層指令控制器
 * 職責：解析選舉配置參數並委派 electionService 儲存或單獨清除選舉設定 (僅管理員權限)
 */
export const electionCommand: ICommand = {
  data: new SlashCommandBuilder()
    .setName('election')
    .setDescription('建立、覆蓋或清除單一選舉配置 (僅管理員權限)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((option) =>
      option.setName('election_name').setDescription('選舉名稱 (不可重複，同名稱將單獨覆蓋)').setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('操作動作 (on: 儲存/覆蓋此選舉 ; off: 清除此選舉)')
        .setRequired(true)
        .addChoices(
          { name: '儲存/覆蓋 (on)', value: 'on' },
          { name: '清除 (off)', value: 'off' }
        )
    )
    .addRoleOption((option) =>
      option.setName('election_role').setDescription('勝選者獲得的身分組').setRequired(false)
    )
    .addRoleOption((option) =>
      option.setName('poll_role').setDescription('進行投票與參選的身分組').setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('voting')
        .setDescription('每位選民最多可投人數 (1~12)')
        .setMinValue(1)
        .setMaxValue(12)
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('elector_number')
        .setDescription('勝選人數（獲得 election_role 的人數，1~12，預設同 voting）')
        .setMinValue(1)
        .setMaxValue(12)
        .setRequired(false)
    )
    .addChannelOption((option) =>
      option
        .setName('election_channel')
        .setDescription('進行選舉的論壇頻道 (允許同頻道舉辦多場選舉)')
        .addChannelTypes(ChannelType.GuildForum)
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('start_time')
        .setDescription('選舉登記開啟時間 (東八區 HH:mm，例如 20:00)')
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('election_duration')
        .setDescription('選舉登記持續時長 (天 day)')
        .setMinValue(1)
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('poll_time')
        .setDescription('投票開啟時間 (東八區 HH:mm，例如 20:00)')
        .setRequired(false)
    )
    .addIntegerOption((option) =>
      option
        .setName('poll_duration')
        .setDescription('投票持續時長 (小時 hour)')
        .setMinValue(1)
        .setRequired(false)
    )
    .addRoleOption((option) =>
      option.setName('manage_role').setDescription('對選舉進行管理的身分組 (主要)').setRequired(false)
    )
    .addRoleOption((option) =>
      option.setName('manage_role_2').setDescription('額外管理身分組 2 (可選)').setRequired(false)
    )
    .addRoleOption((option) =>
      option.setName('manage_role_3').setDescription('額外管理身分組 3 (可選)').setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('election_tag')
        .setDescription('指定參選貼文的論壇標籤名稱 (可區分同頻道多個選舉)')
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('election_channel_name')
        .setDescription('登記階段暫時變更的論壇頻道名稱 (可選，結束後恢復原名)')
        .setMaxLength(100)
        .setRequired(false)
    )
    .addStringOption((option) =>
      option
        .setName('poll_channel_name')
        .setDescription('投票階段暫時變更的論壇頻道名稱 (可選，結束後恢復原名)')
        .setMaxLength(100)
        .setRequired(false)
    ),

  annotations: ['選舉系統', '配置管理'],

  async execute(interaction: ChatInputCommandInteraction) {
    const guild = PermissionGuard.guildGuard(interaction);
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      throw new AppError('權限不足：此指令僅限伺服器管理員 (Administrator) 使用！', 403);
    }

    const electionName = interaction.options.getString('election_name', true);
    const action = interaction.options.getString('action', true) as ElectionAction;
    const electionRole = interaction.options.getRole('election_role');
    const pollRole = interaction.options.getRole('poll_role');
    const voting = interaction.options.getInteger('voting');
    const electorNumber = interaction.options.getInteger('elector_number');
    const electionChannel = interaction.options.getChannel('election_channel') as ForumChannel | null;
    const startTime = interaction.options.getString('start_time');
    const electionDuration = interaction.options.getInteger('election_duration');
    const pollTime = interaction.options.getString('poll_time');
    const pollDuration = interaction.options.getInteger('poll_duration');
    const electionTag = interaction.options.getString('election_tag');
    const electionChannelName = interaction.options.getString('election_channel_name');
    const pollChannelName = interaction.options.getString('poll_channel_name');

    const manageRoleIds: string[] = [];
    for (const optName of ['manage_role', 'manage_role_2', 'manage_role_3']) {
      const r = interaction.options.getRole(optName);
      if (r && !manageRoleIds.includes(r.id)) {
        manageRoleIds.push(r.id);
      }
    }

    await interaction.deferReply({ ephemeral: false });

    const embed = await electionService.setupElection(
      {
        guildId: guild.id,
        electionName,
        action,
        electionRoleId: electionRole?.id,
        pollRoleId: pollRole?.id,
        voting: voting ?? undefined,
        electorNumber: electorNumber ?? undefined,
        electionChannelId: electionChannel?.id,
        startTime: startTime ?? undefined,
        electionDurationDays: electionDuration ?? undefined,
        pollTime: pollTime ?? undefined,
        pollDurationHours: pollDuration ?? undefined,
        manageRoleIds,
        electionTag: electionTag ?? undefined,
        electionChannelName: electionChannelName ?? undefined,
        pollChannelName: pollChannelName ?? undefined,
      },
      electionChannel
    );

    await BaseResponse.send(interaction, embed);
  },
};
