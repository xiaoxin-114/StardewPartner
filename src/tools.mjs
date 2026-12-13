/**
 * Native DSH ToolDefinition builders for StardewPartner.
 * Registered directly into `ctx.tools` (zero MCP HTTP server, zero Pydantic schema bugs).
 */

import {
  DomainError,
  STANDARD_PREFERENCE_SCOPES,
  VALID_TAGS,
  buildNormalizedReminderSchedule,
  formatClock,
  formatDateIndex,
} from './domain.mjs'
import { OBSERVATION_FIELDS } from './game-source.mjs'

const PLACEHOLDER_STRINGS = new Set(['', 'null', 'none', 'undefined', 'nil'])

export function sanitizeToolArgs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, val] of Object.entries(raw)) {
    if (val === null || val === undefined) continue
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (PLACEHOLDER_STRINGS.has(trimmed.toLowerCase())) continue
      out[key] = trimmed
      continue
    }
    out[key] = val
  }
  return out
}

function makeTool({ name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      ...parameters,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(rawArgs, exec) {
      const args = sanitizeToolArgs(rawArgs)
      try {
        const result = await execute(args, exec)
        return JSON.stringify(result)
      } catch (err) {
        const code = err?.code || 'invalid_input'
        const message = err?.message || '工具执行失败'
        return JSON.stringify({ status: 'error', code, message })
      }
    },
  }
}

export function createStardewTools(runtimeOrGetter) {
  const getRuntime = typeof runtimeOrGetter === 'function' ? runtimeOrGetter : () => runtimeOrGetter
  return [
    makeTool({
      name: 'stardew_get_brief',
      description: '获取当前星露谷存档档案、玩家长期偏好、活跃目标、待触发提醒与 SL 回档待确认事项的轻量摘要。不阻塞游戏。',
      parameters: {
        properties: {
          save_profile_id: {
            type: 'string',
            description: '可选：未进入实时游戏时，指定要查看的存档 ID（可先用 stardew_list_saves 查询）。',
          },
        },
      },
      async execute(args) {
        return getRuntime().getBrief(args.save_profile_id || null)
      },
    }),

    makeTool({
      name: 'stardew_list_saves',
      description: '列出本机已记录过的所有星露谷存档（含存档 ID、目录名、角色名、上次记录时间与金币）。未进入游戏时用于确认存档归属。',
      parameters: {
        properties: {},
      },
      async execute() {
        return getRuntime().listSaves()
      },
    }),

    makeTool({
      name: 'stardew_observe_game',
      description: '实时查询当前运行中的星露谷存档状态（金币、体力、生命、位置、日期时间、天气、背包、商店菜单与真购买价、当前地图作物、农场建筑、NPC好感度与今日送礼）。若游戏未开或处于标题页，返回原因与最近缓存档案。',
      parameters: {
        properties: {
          fields: {
            type: 'array',
            items: {
              type: 'string',
              enum: [...OBSERVATION_FIELDS],
            },
            description: '按需读取的实时字段：balance(金币)、energy(体力)、health(生命)、game_clock(日期时间)、weather(天气)、location(位置)、inventory(背包)、shop(商店库存与购买价)、crops(当前地图作物)、farm(农场建筑)、npcs(NPC好感度/心数/位置/今日是否对话与送礼)。',
          },
        },
        required: ['fields'],
      },
      async execute(args) {
        const fields = Array.isArray(args.fields) && args.fields.length > 0
          ? args.fields
          : ['balance', 'game_clock', 'location', 'inventory']
        return getRuntime().observeGame(fields)
      },
    }),

    makeTool({
      name: 'stardew_wiki_search',
      description: '搜索星露谷官方 Wiki（中英文站点），用于查原版物品价格、NPC 喜好、生日、节日、配方与机制。',
      parameters: {
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词，例如 "阿比盖尔"、"鸡舍"、"草莓"。',
          },
          language: {
            type: 'string',
            enum: ['zh', 'en'],
            description: '可选：限定中文(zh)或英文(en)官方站点；省略则按关键词自动选择并回退。',
          },
          limit: {
            type: 'integer',
            description: '可选：返回条数（1~10，默认 5）。',
          },
        },
        required: ['query'],
      },
      async execute(args) {
        if (!args.query) throw new DomainError('invalid_input', '请提供搜索关键词 query。')
        return getRuntime().wiki.search(args.query, { language: args.language || null, limit: args.limit || 5 })
      },
    }),

    makeTool({
      name: 'stardew_wiki_read',
      description: '读取星露谷官方 Wiki 页面正文与表格。page_ref 必须来自 stardew_wiki_search 返回的 page_ref 或官方 Wiki URL。',
      parameters: {
        properties: {
          page_ref: {
            type: 'string',
            description: '必填：官方 Wiki 页面链接（来自 stardew_wiki_search）。',
          },
          section: {
            type: 'string',
            description: '可选：只读取指定章节标题（例如 "礼物"、"日程"）。',
          },
        },
        required: ['page_ref'],
      },
      async execute(args) {
        if (!args.page_ref) throw new DomainError('invalid_input', '请提供官方 Wiki 页面地址 page_ref。')
        return getRuntime().wiki.readPage(args.page_ref, { section: args.section || null })
      },
    }),

    makeTool({
      name: 'stardew_save_goal',
      description:
        '创建或管理玩家目标（create/update/complete/pause/resume/cancel/confirm_rollback）。'
        + '创建时必传 op="create"、title、scope，示例：{"op":"create","scope":"save","title":"和阿比盖尔结婚","tags":["social"]}。'
        + '未使用的可选字段请直接省略，不要填 0、"null" 或自编 goal_id；仅玩家明确说出预算金额时才填 reserve_gold。',
      parameters: {
        properties: {
          op: {
            type: 'string',
            enum: ['create', 'update', 'complete', 'pause', 'resume', 'cancel', 'confirm_rollback'],
            description: '操作类型：create=新建；update=修改；complete=完成；pause=暂停；resume=恢复；cancel=取消；confirm_rollback=回档确认。',
          },
          title: {
            type: 'string',
            description: 'op="create" 时必填：简短目标标题（如 "和阿比盖尔结婚"、"攒钱买鸡舍"）。不要只填在 source_utterance 里。',
          },
          scope: {
            type: 'string',
            enum: ['global', 'save'],
            description: 'op="create" 时必填："save" 绑定当前/指定存档，"global" 跨存档通用。',
          },
          goal_id: {
            type: 'string',
            description: '仅修改/完成/暂停/恢复/取消/回档确认时填写已有目标 ID（来自 stardew_get_brief）；新建时请省略。',
          },
          reserve_gold: {
            type: 'integer',
            description: '可选：仅当玩家明确说出预算/留款金额时填写（非负整数）；未提及请省略，不要填 0。',
          },
          tags: {
            type: 'array',
            items: { type: 'string', enum: [...VALID_TAGS] },
            description: '可选标签列表，如 ["social"]、["money"]；不需要时省略。',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：仅当游戏未进入存档且 scope="save" 时填写（来自 stardew_list_saves）；已进游戏时省略。',
          },
          rollback_action: {
            type: 'string',
            enum: ['restore', 'keep'],
            description: '仅当 op="confirm_rollback" 时填写：restore=恢复进行中，keep=保持已完成。',
          },
          source_utterance: {
            type: 'string',
            description: '可选：用户原话摘要（仅作审计留档，不能替代 title）。',
          },
        },
        required: ['op'],
      },
      async execute(args) {
        return getRuntime().handleSaveGoal(args)
      },
    }),

    makeTool({
      name: 'stardew_create_reminder',
      description:
        '创建一次性提醒。title、scope、trigger_type 为必填；只传与本次 trigger_type 相关的字段，未使用的可选字段请直接省略（不要填 0、"null" 或自编 goal_id）。'
        + '示例1（具体游戏日）：{"title":"阿比盖尔生日送礼物","scope":"save","trigger_type":"game_day","season":"fall","day":13,"year":1}；'
        + '示例2（明天）：{"title":"明天收菜","scope":"save","trigger_type":"game_day","relative_days":1}；'
        + '示例3（具体游戏时刻）：{"title":"上午找皮埃尔","scope":"save","trigger_type":"game_time","season":"fall","day":13,"game_hhmm":"09:00"}。',
      parameters: {
        properties: {
          title: {
            type: 'string',
            description: '必填：简短提醒标题（例如 "阿比盖尔生日送礼物"、"明天收菜"）。不能省略，也不能只填 source_utterance。',
          },
          scope: {
            type: 'string',
            enum: ['global', 'save'],
            description: '作用范围：游戏内日期/时刻/金币提醒必须选 "save"；现实时间提醒可选 "global" 或 "save"。',
          },
          trigger_type: {
            type: 'string',
            enum: ['game_day', 'game_time', 'gold_reached', 'wall_time'],
            description: '触发类型："game_day"=游戏某天早上(06:00)；"game_time"=游戏某天指定时刻；"gold_reached"=金币达标；"wall_time"=现实时间。',
          },
          season: {
            type: 'string',
            enum: ['spring', 'summer', 'fall', 'winter'],
            description: '仅在指定具体游戏日历时填写；使用 relative_days 时请省略。',
          },
          day: {
            type: 'integer',
            description: '仅在指定具体游戏日历时填写（1~28）；使用 relative_days 时请省略。',
          },
          year: {
            type: 'integer',
            description: '可选：游戏第几年（>=1）；已连游戏且不传时默认取当前年份。',
          },
          relative_days: {
            type: 'integer',
            description: '仅用于相对天数（0=今天，1=明天，2=后天）。若已传 season 和 day，请勿传 relative_days！',
          },
          game_hhmm: {
            type: 'string',
            description: '仅当 trigger_type="game_time" 时填写游戏时刻 HH:MM（如 "09:00"、"23:30"）；其他类型省略。',
          },
          target_gold: {
            type: 'integer',
            description: '仅当 trigger_type="gold_reached" 时填写目标金币数；其他类型省略，不要填 0！',
          },
          wall_time_iso: {
            type: 'string',
            description: '仅当 trigger_type="wall_time" 时填写本地时刻或 ISO8601（如 "22:00" 或 "2026-12-09T22:00"）；其他类型省略！',
          },
          goal_id: {
            type: 'string',
            description: '可选：仅当关联已创建的真实目标 UUID 时填写；没有时请直接省略，切勿自编字符串！',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：仅当游戏未进入存档且 scope="save" 时填写（来自 stardew_list_saves）；已进游戏时省略。',
          },
          source_utterance: {
            type: 'string',
            description: '可选：用户原话摘要（不能替代 title）。',
          },
        },
        required: ['title', 'trigger_type'],
      },
      async execute(args) {
        return getRuntime().handleCreateReminder(args)
      },
    }),

    makeTool({
      name: 'stardew_update_reminder',
      description: '取消、暂停、恢复或改期一条已有提醒。传入 reminder_id 与 op 即可。',
      parameters: {
        properties: {
          reminder_id: {
            type: 'string',
            description: '必填：要操作的提醒 ID（来自 stardew_get_brief）。',
          },
          op: {
            type: 'string',
            enum: ['cancel', 'pause', 'resume', 'reschedule'],
            description: '操作：cancel=取消；pause=暂停；resume=恢复；reschedule=改期。',
          },
          title: { type: 'string', description: '可选：修改后的提醒标题。' },
          trigger_type: { type: 'string', enum: ['game_day', 'game_time', 'gold_reached', 'wall_time'] },
          season: { type: 'string', enum: ['spring', 'summer', 'fall', 'winter'] },
          day: { type: 'integer' },
          year: { type: 'integer' },
          relative_days: { type: 'integer' },
          game_hhmm: { type: 'string' },
          target_gold: { type: 'integer' },
          wall_time_iso: { type: 'string' },
          source_utterance: { type: 'string' },
        },
        required: ['reminder_id', 'op'],
      },
      async execute(args) {
        return getRuntime().handleUpdateReminder(args)
      },
    }),

    makeTool({
      name: 'stardew_set_preference',
      description: '保存或撤销玩家的长期偏好。proactivity_level/reply_style/spoiler_policy/addressing 固定为 global；playstyle_focus 固定为 save。',
      parameters: {
        properties: {
          op: {
            type: 'string',
            enum: ['set', 'revoke'],
            description: '默认 set；撤销已有偏好时传 revoke。',
          },
          key: {
            type: 'string',
            enum: Object.keys(STANDARD_PREFERENCE_SCOPES),
            description: '偏好键名，优先使用标准 key；自定义键选 "custom" 并填 custom_key。',
          },
          custom_key: {
            type: 'string',
            description: '仅当 key="custom" 时填写具体偏好键名。',
          },
          value: {
            type: 'string',
            description: '偏好值（op="set" 时必填）。',
          },
          scope: {
            type: 'string',
            enum: ['global', 'save'],
            description: '可选：标准 key 自动校验固定范围；custom 时可指定 global 或 save。',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：未进游戏且 scope="save" 时填写目标存档 ID。',
          },
        },
        required: ['key'],
      },
      async execute(args) {
        return getRuntime().handleSetPreference(args)
      },
    }),

    makeTool({
      name: 'stardew_control',
      description: '响应玩家“安静一会/别插话”或“恢复陪玩提示”的运行时指令。仅暂停主动闲聊插话，用户明确设置的到期提醒仍会送达。',
      parameters: {
        properties: {
          op: {
            type: 'string',
            enum: ['quiet', 'unquiet'],
            description: 'quiet=临时静音主动插话；unquiet=恢复主动插话。',
          },
          duration_minutes: {
            type: 'integer',
            description: '可选：静音时长（1~1440 分钟）；省略则持续到解除或本次会话结束。',
          },
        },
        required: ['op'],
      },
      async execute(args) {
        return getRuntime().controlQuiet(args.op, args.duration_minutes ?? null)
      },
    }),

    makeTool({
      name: 'stardew_history_search',
      description: '按关键词检索过往保存的目标、提醒及状态变更流水记录。',
      parameters: {
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词。',
          },
          limit: {
            type: 'integer',
            description: '可选：返回条数（1~20，默认 8）。',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：限定指定存档 ID。',
          },
        },
        required: ['query'],
      },
      async execute(args) {
        if (!args.query) throw new DomainError('invalid_input', '请提供检索关键词 query。')
        return getRuntime().historySearch(args.query, { limit: args.limit || 8, saveProfileId: args.save_profile_id || null })
      },
    }),
  ]
}

/**
 * Vision screenshot tools exposed ONLY when `config.vision.enabled` is true.
 * Uses DSH's `ctx.attachments.saveImage` when available to emit real `image` ContentBlocks.
 */
export function createStardewVisionTools(runtimeOrGetter, { saveImageAttachment = null, analyzeScreenshot = null } = {}) {
  const getRuntime = typeof runtimeOrGetter === 'function' ? runtimeOrGetter : () => runtimeOrGetter
  return [
    makeTool({
      name: 'stardew_list_screenshots',
      description: '列出当前存档最近缓存的游戏画面截图索引（含 screenshot_id、游戏时间与地点），供 stardew_get_screenshot 回看。',
      parameters: {
        properties: {
          limit: {
            type: 'integer',
            description: '可选：返回条数（1~20，默认 8）。',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：指定存档 ID。',
          },
        },
      },
      async execute(args) {
        return getRuntime().listScreenshots({ limit: args.limit || 8, saveProfileId: args.save_profile_id || null })
      },
    }),

    {
      name: 'stardew_get_screenshot',
      description: '获取当前游戏实时画面截图（target="current"）或按 screenshot_id 读取历史缓存截图；如配置了视觉副模型则自动看图返回文字分析（纯文本主模型也可用），否则直接附带图片。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: {
            type: 'string',
            description: '填 "current" 获取实时画面截图，或填 stardew_list_screenshots 返回的 screenshot_id。',
          },
          question: {
            type: 'string',
            description: '可选：希望重点查看画面的什么内容（例如 "看看我农场布局有什么可优化的" 或 "我面前这是什么建筑"）。',
          },
          save_profile_id: {
            type: 'string',
            description: '可选：指定存档 ID。',
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) {
          try {
            const parsed = JSON.parse(String(value))
            if (parsed?.attachment) {
              const { attachment, ...meta } = parsed
              return [
                { type: 'text', text: JSON.stringify(meta) },
                { type: 'image', attachment },
              ]
            }
          } catch {
            // plain text fallback
          }
          return [{ type: 'text', text: String(value) }]
        },
      },
      async execute(rawArgs) {
        const args = sanitizeToolArgs(rawArgs)
        try {
          const rt = getRuntime()
          const shot = await rt.getScreenshot({
            target: args.target || 'current',
            saveProfileId: args.save_profile_id || null,
          })
          const { pngBuffer, name, mediaType = 'image/png', ...meta } = shot
          const visionCfg = rt?.configManager?.get?.()?.vision || {}
          const visionModel = visionCfg.model || ''
          const visionMaxTokens = visionCfg.maxTokens !== undefined ? visionCfg.maxTokens : 1024
          const analyzer = analyzeScreenshot || rt?.visionAnalyzer || null

          let attachment = null
          if (typeof saveImageAttachment === 'function' && pngBuffer) {
            attachment = await saveImageAttachment({
              data: new Uint8Array(pngBuffer),
              mediaType,
              name,
            })
          }

          // Mode 1: Decoupled vision sidecar model -> analyze via VLM and return pure text to fast text-only main LLM!
          if (visionModel && typeof analyzer === 'function' && (attachment || pngBuffer)) {
            const visualDescription = await analyzer({
              attachment,
              pngBuffer,
              question: args.question || '请简洁描述当前《星露谷物语》游戏画面中的关键信息、建筑布局、角色位置和显眼物品。',
              meta,
              modelSpec: visionModel,
              maxTokens: visionMaxTokens,
            })
            return JSON.stringify({
              ...meta,
              mode: 'vision_sidecar',
              vision_model: visionModel,
              visual_description: visualDescription,
            })
          }

          // Mode 2: Native image attachment passthrough (when main session itself is a VLM)
          if (attachment) {
            return JSON.stringify({ ...meta, attachment })
          }
          return JSON.stringify({ ...meta, image_attached: false, note: '当前宿主未提供附件存储，仅返回截图元数据。' })
        } catch (err) {
          return JSON.stringify({
            status: 'error',
            code: err?.code || 'unavailable',
            message: err?.message || '获取游戏截图失败',
          })
        }
      },
    },
  ]
}

export { buildNormalizedReminderSchedule, formatClock, formatDateIndex }
