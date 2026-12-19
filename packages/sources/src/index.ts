import type { SourceDescriptor } from '@shiome/shared';
import { BANGUMI_SOURCE_DESCRIPTOR } from './bangumi/descriptor.js';
import { EHENTAI_SOURCE_DESCRIPTOR } from './ehentai/descriptor.js';
import { EXHENTAI_SOURCE_DESCRIPTOR } from './exhentai/descriptor.js';
import { FANZA_SOURCE_DESCRIPTOR } from './fanza/descriptor.js';
import { FC2_SOURCE_DESCRIPTOR } from './fc2/descriptor.js';
import { GIGAVIEWER_SOURCE_DESCRIPTOR } from './gigaviewer/descriptor.js';
import { JAVBUS_SOURCE_DESCRIPTOR } from './javbus/descriptor.js';
import { JAVDB_SOURCE_DESCRIPTOR } from './javdb/descriptor.js';
import { JAVMENU_SOURCE_DESCRIPTOR } from './javmenu/descriptor.js';
import { JM_SOURCE_DESCRIPTOR } from './jm/descriptor.js';
import { MANGADEX_SOURCE_DESCRIPTOR } from './mangadex/descriptor.js';
import { MGSTAGE_SOURCE_DESCRIPTOR } from './mgstage/descriptor.js';
import { DEMO_STAGES } from './stages.js';
import { SUWAYOMI_SOURCE_DESCRIPTOR } from './suwayomi/descriptor.js';
import {
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
  ONEPONDO_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  STUDIO_SOURCE_DESCRIPTORS,
  TENMUSUME_SOURCE_DESCRIPTOR,
} from './studios/descriptors.js';
import { TELEGRAM_SOURCE_DESCRIPTOR } from './telegram/descriptor.js';

export {
  DEMO_STAGES,
  TELEGRAM_SOURCE_DESCRIPTOR,
  MANGADEX_SOURCE_DESCRIPTOR,
  GIGAVIEWER_SOURCE_DESCRIPTOR,
  BANGUMI_SOURCE_DESCRIPTOR,
  SUWAYOMI_SOURCE_DESCRIPTOR,
  EXHENTAI_SOURCE_DESCRIPTOR,
  EHENTAI_SOURCE_DESCRIPTOR,
  JM_SOURCE_DESCRIPTOR,
  JAVDB_SOURCE_DESCRIPTOR,
  JAVBUS_SOURCE_DESCRIPTOR,
  JAVMENU_SOURCE_DESCRIPTOR,
  FANZA_SOURCE_DESCRIPTOR,
  FC2_SOURCE_DESCRIPTOR,
  MGSTAGE_SOURCE_DESCRIPTOR,
  ONEPONDO_SOURCE_DESCRIPTOR,
  TENMUSUME_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
  STUDIO_SOURCE_DESCRIPTORS,
};

export const CATALOG_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'catalog',
  name: '潮汐目录',
  description:
    '虚构公开目录与周期榜单来源，按普通进程池按需运行，支持周期榜单窗口与主题标签检索。',
  access: 'public',
  processModel: 'ordinary',
  category: 'fictional',
  is_fictional: true,
  queries: [
    {
      kind: 'ranking',
      label: '周期榜单',
      description: '从首页重读有限页数的周期榜单窗口，无跨轮游标。',
      fields: [
        {
          key: 'board',
          label: '榜单周期',
          type: 'select',
          required: true,
          defaultValue: 'weekly',
          options: [
            { value: 'weekly', label: '本周精选' },
            { value: 'monthly', label: '月度归档' },
            { value: 'newcomer', label: '新锐观察' },
          ],
          description: '选择要关注的目录榜单分类',
        },
        {
          key: 'limit_pages',
          label: '最多扫描页数',
          type: 'integer',
          defaultValue: 2,
          min: 1,
          max: 5,
          description: '每轮刷新最多读取的榜单页数（1–5）',
        },
      ],
    },
    {
      kind: 'topic',
      label: '主题检索',
      description: '按主题标签检索目录条目，可选包含归档作品。',
      fields: [
        {
          key: 'tag',
          label: '主题标签',
          type: 'text',
          required: true,
          placeholder: '海图',
          description: '输入作品标题、作者或标签关键词（如 海图、灯塔、观测）',
        },
        {
          key: 'include_archived',
          label: '包含归档条目',
          type: 'boolean',
          defaultValue: false,
          description: '是否同时检索已归档的历史目录作品',
        },
      ],
    },
  ],
};

export const BULLETIN_SOURCE_DESCRIPTOR: SourceDescriptor = {
  id: 'bulletin',
  name: '汐信简报',
  description:
    '虚构需登录授权的频道简报来源，在专用常驻进程内按账号复用会话，各频道独立维护增量进度。',
  access: 'account',
  processModel: 'dedicated',
  category: 'fictional',
  is_fictional: true,
  queries: [
    {
      kind: 'channel',
      label: '订阅频道',
      description: '按频道增量读取历史与新增消息，支持纯文字链接消息和合集消息。',
      fields: [
        {
          key: 'channel',
          label: '频道编号',
          type: 'text',
          required: true,
          defaultValue: 'harbor-watch',
          placeholder: '例如 harbor-watch',
          description: '虚构频道标识，例如 harbor-watch 或 reef-notes',
        },
        {
          key: 'include_text_only',
          label: '包含纯文字消息',
          type: 'boolean',
          defaultValue: true,
          description: '同时检查仅含文字或隐藏链接、没有媒体附件的消息',
        },
        {
          key: 'max_pages',
          label: '最多回溯页数',
          type: 'integer',
          defaultValue: 3,
          min: 1,
          max: 10,
          description: '每轮刷新最多翻阅的消息页数（1–10）',
        },
      ],
    },
  ],
};

export const BUILTIN_SOURCES: readonly SourceDescriptor[] = [
  // Real-time channel source (1)
  TELEGRAM_SOURCE_DESCRIPTOR,
  // Real general manga sources (4)
  MANGADEX_SOURCE_DESCRIPTOR,
  GIGAVIEWER_SOURCE_DESCRIPTOR,
  BANGUMI_SOURCE_DESCRIPTOR,
  SUWAYOMI_SOURCE_DESCRIPTOR,
  // Real 18x comic / gallery sources (3)
  EXHENTAI_SOURCE_DESCRIPTOR,
  EHENTAI_SOURCE_DESCRIPTOR,
  JM_SOURCE_DESCRIPTOR,
  // Real AV core sources (3)
  JAVDB_SOURCE_DESCRIPTOR,
  JAVBUS_SOURCE_DESCRIPTOR,
  JAVMENU_SOURCE_DESCRIPTOR,
  // Real AV rankings & studio catalog sources (7)
  FANZA_SOURCE_DESCRIPTOR,
  FC2_SOURCE_DESCRIPTOR,
  MGSTAGE_SOURCE_DESCRIPTOR,
  ONEPONDO_SOURCE_DESCRIPTOR,
  TENMUSUME_SOURCE_DESCRIPTOR,
  PACOPACOMAMA_SOURCE_DESCRIPTOR,
  CARIBBEANCOM_SOURCE_DESCRIPTOR,
  // Offline fictional rehearsal sources (2)
  CATALOG_SOURCE_DESCRIPTOR,
  BULLETIN_SOURCE_DESCRIPTOR,
] as const;

export function getSourceDescriptor(
  id: string,
  extraDescriptors?: readonly SourceDescriptor[],
): SourceDescriptor | undefined {
  const builtIn = BUILTIN_SOURCES.find((source) => source.id === id);
  if (builtIn) {
    return builtIn;
  }
  return extraDescriptors?.find((source) => source.id === id);
}
