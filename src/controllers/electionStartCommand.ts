import {
  AutocompleteInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
} from 'discord.js';
import { ICommand } from '../utils/commands';
import { electionService } from '../services/electionService';
import { PermissionGuard } from '../utils/permissionGuard';
import { ElectionAction } from '../models/election/electionDTO';

/**
 * /election_start 表現層指令控制器
 * 職責：解析選舉項目參數與執行精靈啟動或終止流程 (僅 manage_role 或管理員可使用)
 */
export const electionStartCommand: ICommand = {
  data: new SlashCommandBuilder()
    .setName('election_start')
    .setDescription('發起或立即終止選舉項目 (支援同時舉辦多個選舉)')
    .addStringOption((option) =>
      option
        .setName('election_name_project')
        .setDescription('選舉項目名稱 (可同時發起多個不同日期的選舉項目)')
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('election_choose')
        .setDescription('選擇已儲存的選舉 (多選請以逗號分隔，例如: 選舉A,選舉B)')
        .setAutocomplete(true)
        .setRequired(true)
    )
    .addStringOption((option) =>
      option
        .setName('action')
        .setDescription('操作動作 (on: 開啟設定精靈 ; off: 立即終止並清除本次舉辦)')
        .setRequired(true)
        .addChoices(
          { name: '開啟發起 (on)', value: 'on' },
          { name: '立即終止清除 (off)', value: 'off' }
        )
    )
    .addStringOption((option) =>
      option
        .setName('start_day')
        .setDescription('選擇舉辦日期 (東八區 YYYY-MM-DD，例如 2026-12-10)')
        .setRequired(false)
    )
    .addChannelOption((option) =>
      option
        .setName('announcement_channel')
        .setDescription('發送發起公告、投票公告與選舉結果的文字或公告頻道')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false)
    )
    .addAttachmentOption((option) =>
      option.setName('event_image').setDescription('Discord 伺服器活動封面圖片 (可選)').setRequired(false)
    ),

  annotations: ['選舉系統', '發起排程'],

  async autocomplete(interaction: AutocompleteInteraction) {
    if (!interaction.guildId) {
      await interaction.respond([]);
      return;
    }

    const focused = interaction.options.getFocused();
    const choices = await electionService.getElectionAutocompleteChoices(interaction.guildId, focused);
    await interaction.respond(choices);
  },

  async execute(interaction: ChatInputCommandInteraction) {
    const guild = PermissionGuard.guildGuard(interaction);

    const projectName = interaction.options.getString('election_name_project', true);
    const electionChoose = interaction.options.getString('election_choose', true);
    const action = interaction.options.getString('action', true) as ElectionAction;
    const startDay = interaction.options.getString('start_day');
    const announcementChannel = interaction.options.getChannel('announcement_channel');
    const eventImage = interaction.options.getAttachment('event_image');

    await interaction.deferReply({ ephemeral: action === 'on' });

    const { embed, components } = await electionService.handleElectionStartCommand(interaction, {
      guildId: guild.id,
      userId: interaction.user.id,
      projectName,
      action,
      electionChooseRaw: electionChoose,
      startDay,
      announcementChannelId: announcementChannel?.id,
      eventImageUrl: eventImage?.url,
      eventImageContentType: eventImage?.contentType,
    });

    await interaction.editReply({
      embeds: [embed],
      components,
    });
  },
};
