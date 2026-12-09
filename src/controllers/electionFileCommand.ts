import {
  ChannelType,
  ChatInputCommandInteraction,
  ForumChannel,
  SlashCommandBuilder,
} from 'discord.js';
import { ICommand } from '../utils/commands';
import { electionService } from '../services/electionService';
import { BaseResponse } from '../utils/baseResponse';
import { PermissionGuard } from '../utils/permissionGuard';
import { ElectionAction } from '../models/election/electionDTO';

/**
 * /election_file 表現層指令控制器
 * 職責：設定選舉結束後自動歸檔記錄的論壇頻道 (僅 manage_role 或管理員可使用)
 */
export const electionFileCommand: ICommand = {
  data: new SlashCommandBuilder()
    .setName('election_file')
    .setDescription('設定選舉結束後自動歸檔歷史記錄的論壇頻道')
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('操作動作 (on: 開啟或覆蓋 ; off: 關閉歸檔)')
        .setRequired(true)
        .addChoices(
          { name: '開啟/覆蓋 (on)', value: 'on' },
          { name: '關閉 (off)', value: 'off' }
        )
    )
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('存放選舉歷史記錄的論壇頻道 (action 為 on 時必填)')
        .addChannelTypes(ChannelType.GuildForum)
        .setRequired(false)
    ),

  annotations: ['選舉系統', '歷史歸檔'],

  async execute(interaction: ChatInputCommandInteraction) {
    const guild = PermissionGuard.guildGuard(interaction);

    const action = interaction.options.getString('action', true) as ElectionAction;
    const channel = interaction.options.getChannel('channel') as ForumChannel | null;

    await interaction.deferReply({ ephemeral: false });

    const embed = await electionService.setupElectionFile(
      interaction,
      {
        guildId: guild.id,
        action,
        channelId: channel?.id,
      },
      channel
    );

    await BaseResponse.send(interaction, embed);
  },
};
