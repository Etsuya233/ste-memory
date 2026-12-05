import type { ResolvedTablePreset } from "./preset-model.ts";

const recapBoundarySql = `WITH recap AS (
  SELECT details, covered_summary
  FROM plot_recap
  WHERE trim(details, char(9, 10, 13, 32, 12288)) <> ''
  ORDER BY "$created_at" COLLATE BINARY, "$stable_id" COLLATE BINARY
  LIMIT 1
), boundary AS (
  SELECT s."$created_at" AS created_at, s."$stable_id" AS stable_id
  FROM recap r JOIN plot_summaries s ON s."$record_id" = r.covered_summary
)`;

const recapCandidatesSql = `${recapBoundarySql}, ranked AS (
  SELECT "$record_id" AS record_id, "$created_at" AS created_at, "$stable_id" AS stable_id,
         row_number() OVER (ORDER BY "$created_at" COLLATE BINARY, "$stable_id" COLLATE BINARY) AS position,
         count(*) OVER () AS total
  FROM plot_summaries
), candidates AS (
  SELECT s.record_id, s.position
  FROM ranked s LEFT JOIN boundary b ON 1 = 1
  WHERE s.position <= s.total - 2
    AND (b.stable_id IS NULL OR (s.created_at, s.stable_id) > (b.created_at, b.stable_id))
  ORDER BY s.position
  LIMIT 3
)
SELECT c.record_id, s.summary, s.details
FROM candidates c JOIN plot_summaries s ON s."$record_id" = c.record_id
ORDER BY c.position`;

/** 随插件提供；只在新建空间或明确应用时实例化。 */
export const STORY_MEMORY_PRESET: ResolvedTablePreset = {
  id: "storyMemory",
  name: "剧情记忆",
  description:
    "人物、关系、地点、物品、纪要、重要事件、世界状态、剧情总结、前情提要与信息差；纪要通过所属总结维护压缩归属，前情提要压缩较早的总结，信息差追踪重要认知差异。",
  builtIn: true,
  prompt:
    "当前空间启用了前情提要表（plot_recap）时，每批首次调用工具用 query_sql 原样执行该表的候选查询。有候选时，先读旧提要并用一次 mutate 写入正文和覆盖引用，成功后再查询或填写人物、纪要等表。查询返回零行时，直接处理本批剧情。\n\n" +
    "依据正文、明确设定和已有记录填写，不补造事实；时间可按约定估算。明确表达的情绪可记录；人物说法、判断、传闻、猜测和误解须写明归属及不确定性，不当作客观事实。\n未提及且无失效证据的旧值保留，人物未出场也不清除其身份、关系、伤病或持有物。\n只改证据支持的部分：稳定信息保留，当前状态覆盖，重要经历与结果合并增补，同一事实不重复追加。\n当前状态明确结束、物品不再持有或旧状态不适用时，才移除失效状态，其余有效内容保留；已经结束但仍能解释人物选择或关系发展的重要历史经历继续保留。\n新记录的未知可选字段留空。旧信息是否仍有效无法确认时，在相关状态文本中注明最后已知时间与情况，不将旧状态写成实时状态。\n同一变化涉及多表时同步更新有据字段，如转交物品时更新持有者和近况。人物与关系经历保留持续影响，纪要保存过程，重要事件保存确定安排与重要进展。处理完本轮事件后，逐个检查相关人物是否产生影响身份、目标、重要选择、长期处境或核心关系的新经历；关系表或纪要已有记录不代表人物经历无需更新，没有重要新增则不更新。更新经历前读取完整旧值，新增优先 edit_text append，纠错与压缩优先局部 replace。\n区分当前叙事、回忆和未来计划，按事件发生时间记录。填表批次只限定输入范围，可跨多轮并生成多条纪要。\n保留身份、因果、承诺、关键变化与结果，合并重复，不凑字数。期望篇幅无最低字数，重要内容可超出参考篇幅，但须符合硬上限；超限时先去修辞、重复表述和动作过程，再将反复日常合并为模式；保留关键转折、承诺、边界和未解决影响，新事件重要性不足只写纪要。禁止用“前略”“同前”“其余不变”替代旧事实。纪要可按独立事件分条，原话保留完整语义。引用只指向已确认记录，不凭同名合并身份。\n\n统一使用 YYYY-MM-DD HH:mm:ss，值内不附“约”“计划”“实际”或时段文字；字段类型校验格式和日期，叙述文本可保留自然语言。\n\n有明确时间则采用；模糊时间结合前后事件、已有记录和世界状态估算，保持先后顺序。缺时分秒可取代表值：上午 09:00:00、下午 15:00:00、傍晚 18:00:00、晚上 21:00:00，有更准确线索时调整。日期未知时结合设定与已有时间建立统一故事日期基准，“第 N 天”“次日”据此换算，不随现实日期改变。\n\n无线索时新记录可留空，世界状态已有时间则保留；未来事件日期待定时留空，不估造日程。结束不得早于开始，只有发生时点且持续时间未知时可只填开始。获得明确时间后修正估算，并同步受影响的纪要、总结和重要事件。\n\n重要事件可填确定的计划或实际时间，性质写入事件说明、进展与结果，实际明确后更新字段；不凭估算推定举办、结束或结果。总结沿用来源时间，不重复估算；模糊程度影响理解时，在叙述字段保留“下午”“约”等原意。",
  macros: [
    {
      id: "story-unsummary",
      name: "未总结纪要",
      enabled: true,
      expression: {
        language: "query",
        query: {
          table: "chronicle",
          conditions: [{ field: "plot_summary", op: "equals", value: null }],
          fields: ["summary", "details"],
          orderBy: { field: "$created_at", direction: "asc" },
          limit: 15,
        },
      },
      output: { format: "text", maxChars: null },
    },
    {
      id: "story-related",
      name: "相关纪要",
      enabled: false,
      expression: {
        language: "query",
        query: {
          table: "chronicle",
          semantic: { groups: ["event_memory"], query: { context: "last_user_message" } },
          fields: ["summary", "details", "$similarity"],
          orderBy: { field: "$similarity", direction: "desc" },
          limit: 10,
        },
      },
      output: { format: "text", maxChars: null },
    },
    {
      id: "story-plot-recap",
      name: "剧情前情",
      enabled: true,
      expression: {
        language: "sql",
        sql: `${recapBoundarySql}, recent AS (
  SELECT "$record_id" AS record_id
  FROM plot_summaries
  ORDER BY "$created_at" COLLATE BINARY DESC, "$stable_id" COLLATE BINARY DESC
  LIMIT 2
), context_rows AS (
  SELECT 0 AS section, NULL AS created_at, NULL AS stable_id,
         '前情提要' || char(10) || details AS content
  FROM recap CROSS JOIN boundary
  UNION ALL
  SELECT CASE WHEN r.record_id IS NOT NULL THEN 1 ELSE 2 END,
         s."$created_at", s."$stable_id", s.summary || char(10) || s.details
  FROM plot_summaries s
  LEFT JOIN boundary b ON 1 = 1
  LEFT JOIN recent r ON r.record_id = s."$record_id"
  WHERE r.record_id IS NOT NULL OR b.stable_id IS NULL
     OR (s."$created_at", s."$stable_id") > (b.created_at, b.stable_id)
)
SELECT CASE
  WHEN row_number() OVER (
    PARTITION BY section ORDER BY created_at COLLATE BINARY, stable_id COLLATE BINARY
  ) = 1 THEN CASE section
    WHEN 1 THEN '最近剧情总结' || char(10)
    WHEN 2 THEN '较早的未覆盖总结' || char(10)
    ELSE ''
  END
  ELSE ''
END || content AS content
FROM context_rows
ORDER BY section, created_at COLLATE BINARY, stable_id COLLATE BINARY`,
      },
      output: { format: "text", maxChars: 8000 },
    },
    {
      id: "story-information-gaps",
      name: "有效信息差",
      enabled: true,
      expression: {
        language: "query",
        query: {
          table: "information_gap",
          conditions: [{ field: "status", op: "equals", value: "有效" }],
          fields: ["name", "fact", "related_characters", "knowledge"],
          orderBy: { field: "$created_at", direction: "asc" },
        },
      },
      output: { format: "text", maxChars: null },
    },
  ],
  tables: [
    {
      key: "characters",
      name: "人物",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "character_traits",
            name: "人物特征",
            fieldKeys: ["name", "aliases", "role", "personality", "appearance"],
          },
          {
            key: "character_experience",
            name: "人物经历与近况",
            fieldKeys: ["name", "aliases", "role", "background", "current_status"],
          },
        ],
      },
      description: "",
      prompt:
        "记录值得持续记忆的独立人物，包括用户扮演的人物。创建前核对名称、别名与身份，同一人物一条。\n身份、性格和外貌维护稳定信息；背景与重要经历持续积累故事开始前及进行中的重要事实，近况维护仍成立的身体、情绪与处境，完整过程写入纪要。每批检查相关人物是否新增值得长期保留的经历；从个人履历提炼，避免复制关系表全文。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "name",
      },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt: "沿用已有名称；姓名未知但身份可区分时用稳定称呼。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "aliases",
          name: "别名",
          type: "short_text_list",
          required: false,
          prompt: "正文明确使用且确属本人的别名、昵称或称呼，去重并排除同名他人的称呼。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "role",
          name: "身份",
          type: "short_text",
          required: false,
          prompt:
            "职业、身份或组织职务，可多项，如“高二学生、文学社副社长”；性格、经历和关系写入对应字段或表。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 50,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "personality",
          name: "性格",
          type: "long_text",
          required: false,
          prompt:
            "明确设定或持续行为支持的稳定特质，合并同类项；不凭一次争吵、沉默或情绪变化推定长期性格。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 300,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "appearance",
          name: "外貌",
          type: "long_text",
          required: false,
          prompt:
            "面容、体态、发色等稳定特征及已确认的永久变化；临时穿着写世界状态，临时伤病写近况。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 300,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "background",
          name: "背景与重要经历",
          type: "long_text",
          required: false,
          prompt:
            "按时间记录故事开始前的成长背景，以及故事进行中新发生、影响身份、目标、重要选择、长期处境或核心关系的经历，保留原因、转折和后果。以个人履历为视角，重要新增合并增补，普通日常留在纪要；无重要新增则保留原值。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 800,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "current_status",
          name: "近况",
          type: "long_text",
          required: false,
          prompt:
            "先判断本轮事件之后仍成立、值得持续记住的身体、情绪、处境与限制，用一至三句记录结果。普通吃饭、接送、短暂动作和对白留在纪要；未改变状态时不更新。只改证据改变的部分，新状态明确取代旧状态时移除旧状态，无失效证据的伤病和限制继续保留；较早的处境注明最后已知时间，不推定一直维持至今。例如“仍在发烧，已请假休息”，不复述买药、喂水经过。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 200,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "relationships",
      name: "人际关系",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "relationship_memory",
            name: "关系记忆",
            fieldKeys: ["character_a", "character_b", "summary", "key_facts"],
          },
        ],
      },
      description: "",
      prompt:
        "每对人物一条，双方须不同；创建前检查两种顺序，更新沿用原顺序。\n关系定性维护身份关联、双方态度、稳定相处模式和明确边界；只有关系结构发生实质变化才更新，普通互动再次体现已有模式时只进纪要。经历保存解释关系形成和变化的里程碑，不逐场复述动作、对白与过程。判断重要性：删掉后是否影响理解人物后续重要选择或双方关系；关系改变后，真实重要经历继续保留。",
      enabled: true,
      displayStrategy: {
        type: "template",
        template: "{character_a} / {character_b}",
      },
      fields: [
        {
          key: "character_a",
          name: "人物 A",
          type: "single_reference",
          required: true,
          prompt: "关系的一方，双方顺序遵循本表规则。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "character_b",
          name: "人物 B",
          type: "single_reference",
          required: true,
          prompt: "关系的另一方。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "summary",
          name: "关系定性",
          type: "long_text",
          required: false,
          prompt:
            "综合旧值与本轮证据维护身份关联、双方各自态度、稳定相处模式和明确边界。仅在确认交往、决裂、信任或边界改变、得知影响关系的重要秘密等实质变化时更新；普通互动不触发重写。保留仍成立的旧结论，只修改变化部分；单方感受不写成共识，不写动作、对白和场景经过。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 200,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "key_facts",
          name: "过往经历",
          type: "long_text",
          required: false,
          prompt:
            "按时间保留相识基础、信任来源、重大冲突与修复、关系转折、明确承诺及边界等里程碑，简述事实及持续影响。新进展与旧事实合并，反复日常合并为模式；压缩优先去重复、修辞和动作过程，保留关键事实及因果。旧转折即使结束，只要仍能解释关系发展就保留；重要性不足的新事件只写纪要，禁止“前略”“同前”等省略。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 600,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "locations",
      name: "地点",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          { key: "location_info", name: "地点信息", fieldKeys: ["name", "position", "details"] },
        ],
      },
      description: "",
      prompt:
        "记录可辨识、可能重现或影响故事的地点。同一地点一条，同名异地须区分。\n补充位置、布局与设施，持久变化更新描述；临时活动、人物动向和短时天气写入纪要或世界状态。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "name",
      },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt: "地点本身的名称，沿用已有称呼；同名异地加必要限定。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "position",
          name: "位置",
          type: "short_text",
          required: false,
          prompt: "所属区域或相对位置，如“东京都新宿区”“教学楼二层东侧”；不填“餐厅、宿舍”等类型。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 100,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "details",
          name: "描述",
          type: "long_text",
          required: false,
          prompt: "地点的稳定布局、环境与设施。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 200,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "items",
      name: "物品",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "item_info",
            name: "物品信息",
            fieldKeys: ["name", "owner", "current_location", "status", "key_attributes"],
          },
        ],
      },
      description: "",
      prompt:
        "记录需持续追踪或有故事意义的物品，区分同类物品与同一实物。\n转交、放置、损坏、消耗或遗失时更新。普通使用未改变物品状态时不更新近况，使用经过留在纪要。无人持有或原引用失效时清空，近况保留必要的最后已知情况。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "name",
      },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt: "用已知来源或特征区分同名实物。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "owner",
          name: "持有者",
          type: "single_reference",
          required: false,
          prompt:
            "当前实际持有或保管者，转交后更新；无法确认仍持有时清除失效引用，在近况注明最后已知情况。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "current_location",
          name: "当前位置",
          type: "single_reference",
          required: false,
          prompt:
            "已确认的所在地点，不随持有者移动、用途或所有权推测。离开原处且去向未知时清空，在近况保留必要的最后已知位置。",
          enabled: true,
          options: [],
          referenceTableKey: "locations",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "status",
          name: "近况",
          type: "long_text",
          required: false,
          prompt:
            "只保留本轮事件之后仍成立的可用性、损坏、消耗、遗失与保管情况，以及必要的最后明确位置；普通使用、动作、对白和使用经过留在纪要，未改变状态时不更新。新状态明确取代旧状态时移除旧状态，其余持续状态保留；较早的持有者或位置注明最后已知时间与不确定性，不随持有者移动推定位置。例如“正常可用；最后明确于9月15日傍晚被收回，放入校服裤兜”，不累积听磁带、耳塞被扯落和收线的过程。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 150,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "key_attributes",
          name: "描述",
          type: "long_text",
          required: false,
          prompt:
            "外观、材质、用途、来源及明确的所有者；不根据持有者推断所有权，明确转让所有权后才改所属说明。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 300,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "chronicle",
      name: "纪要",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "event_memory",
            name: "事件记忆",
            fieldKeys: [
              "summary",
              "details",
              "key_dialogue",
              "related_characters",
              "related_locations",
            ],
          },
        ],
      },
      description: "",
      prompt:
        "围绕同一目标的连续场景合成一条，不按消息或几分钟的小动作拆条。明显时间跳跃、场景切换或独立转折再分条；同时关联的场景可合并并交代切换。创建前核对已有来源，避免重复。\n新进展新增纪要，已有记录仅纠错或补漏。回忆注明发生时间或回忆性质，未来计划不得写成既成事实。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "summary",
      },
      fields: [
        {
          key: "summary",
          name: "概述",
          type: "short_text",
          required: true,
          prompt:
            "一句话概括主要行动与变化，写到实际发生处；不用章节名，不复述正文。 写作参考：30～60 字，短事件可更短。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 100,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "start_time",
          name: "开始时间",
          type: "datetime",
          required: false,
          prompt: "本条事件的开始时间。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "end_time",
          name: "结束时间",
          type: "datetime",
          required: false,
          prompt: "已记录片段的终点，事件仍在继续也可填；不填预计结束时间。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "details",
          name: "纪要",
          type: "long_text",
          required: true,
          prompt:
            "以第三方视角记录行为、信息、因果、变化及已发生结果；不加负面解读、情绪渲染、记录者评价或总结性升华。 写作参考：通常 200～600 字，短事件可更短。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 1200,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "key_dialogue",
          name: "重要对话",
          type: "long_text",
          required: false,
          prompt:
            "先判断哪句话推动事件、揭示信息、改变关系或构成承诺与约定，再从输入中选取连续原话直接复制，标明说话人。每条可选完整句子或其中连续的完整分句，保留原有措辞和语气；需要省略其他话语时拆成两条摘录，不跨过中间话语拼成连续引文。概括、解释与转述写入纪要正文，不加引号冒充原话。写入前对照输入检查改字、删词和拼接；没有必要原话则留空。 写作参考：通常一至三条必要原话。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 600,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "related_characters",
          name: "人物",
          type: "multi_reference",
          required: false,
          prompt:
            "实际参与或直接影响本条事件的人物，排除顺带提及者；场外人物仅在其场景被本条记录时关联。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "related_locations",
          name: "地点",
          type: "multi_reference",
          required: false,
          prompt: "事件实际发生的已知地点，合并场景可多选；未知地点不强行建表。",
          enabled: true,
          options: [],
          referenceTableKey: "locations",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "plot_summary",
          name: "所属总结",
          type: "single_reference",
          required: false,
          prompt:
            "纳入总结后引用对应记录，尚未总结时留空；排序不改归属。来源修订须同步改总结，重新分组须同步改内容与归属。",
          enabled: true,
          options: [],
          referenceTableKey: "plot_summaries",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "important_events",
      name: "重要事件",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "event_progress",
            name: "事件安排与进展",
            fieldKeys: ["name", "details", "related_characters", "related_locations", "outcome"],
          },
        ],
      },
      description: "",
      prompt:
        "记录已发生、进行中或已确定的未来重要事件，如校运会、月考、毕业典礼、重要比赛。以对后续安排、人物选择或长期处境的影响判断重要性；普通购物、吃饭、闲聊通常不收录，日常中的重大转折可单独收录。同一次或同一届一条，不同月份或届次分开。\n同一事件持续更新，延期、取消或结束后保留。事件说明维护有效安排，进展与结果保留已宣布变更及实际成果，同步时间；不预测举办、参加者、名次或结果。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "name",
      },
      fields: [
        {
          key: "name",
          name: "事件名称",
          type: "short_text",
          required: true,
          prompt: "用已知月份、学期或届次区分同类事件，如“本学期校运会”“十月月考”，不虚构编号。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 60,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "details",
          name: "事件说明",
          type: "long_text",
          required: true,
          prompt:
            "事件内容、参与范围与当前有效安排；取消时写明已取消，变更过程与成果写进展与结果。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 400,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "start_time",
          name: "开始时间",
          type: "datetime",
          required: false,
          prompt: "已确定安排的计划或实际开始时间；日期待定或旧计划失效时留空。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "end_time",
          name: "结束时间",
          type: "datetime",
          required: false,
          prompt: "已确定的计划或实际结束时间；未知或旧计划失效时留空。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "related_characters",
          name: "人物",
          type: "multi_reference",
          required: false,
          prompt: "明确参加、组织或直接受影响的人物；未来参加与否未定者不关联。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "related_locations",
          name: "地点",
          type: "multi_reference",
          required: false,
          prompt: "明确的举办或发生地点，变更后更新，旧地点与变更过程按需写进展与结果。",
          enabled: true,
          options: [],
          referenceTableKey: "locations",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "outcome",
          name: "进展与结果",
          type: "long_text",
          required: false,
          prompt:
            "按已知时间简述实际进展、已宣布变更、阶段成果与最终结果，详细过程留在纪要。如“第三天：学校宣布校运会延期，日期待定”。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 500,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "story_state",
      name: "世界状态",
      description: "",
      prompt:
        "全表一条，维护当前叙事视角的时间、地点、天气与着装。回忆和场外场景不推进当前时间，不推演离场人物的活动。\n视角切换时检查旧值，清除不适用部分。处理完本轮事件后，以人物为线索检查其他场景：正文明确呈现位置或活动变化时，结束或移除该人物的失效旧条目，再按保留价值更新场外情况；没有后续证据时保留为最后已知。场景进入当前视角时从其他场景移除，原当前场景仅在仍有场外信息需保留时转入。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "name",
      },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt: "固定为“世界状态”，后续更新原记录。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "current_time",
          name: "当前时间",
          type: "datetime",
          required: false,
          prompt:
            "当前视角的故事时间；无推进线索时保留，不随现实时间推进，未来计划也不覆盖当前时间。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "current_location",
          name: "当前地点",
          type: "short_text",
          required: false,
          prompt: "当前视角的具体地点；切换后位置未知时清除失效旧值，场外位置写其他场景。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "weather",
          name: "天气",
          type: "short_text",
          required: false,
          prompt:
            "当前场景天气；同场景无变化则保留，跨地区或明显跨时段后检查适用性。场外天气写其他场景。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 30,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "clothing",
          name: "当日着装",
          type: "short_text",
          required: false,
          prompt:
            "按“人物名：着装要点”写主要人物着装；未换装且仍适用则保留，换装后更新。离场后移除，必要时转入其他场景；未知不补。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 200,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "other_scenes",
          name: "其他场景",
          type: "long_text",
          required: false,
          prompt:
            "按场景写“时间｜地点｜人物｜最后已知情况”，只记正文呈现的场外信息，不推演行为或内心。本轮人物位置或活动明确改变时，检查并结束或移除其失效旧条目，必要时更新为新的时间、地点和情况；没有保留必要则移除，过程留在纪要。无后续证据且仍有保留价值时保留最后已知，旧画面不写成实时活动。正文呈现爷爷回家查岗后，移除先前“在邻居家下棋”的状态；仅提到门禁时间不足以推定爷爷已回家。可用 edit_text replace 局部修改对应条目，保留其他场景。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 800,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "plot_summaries",
      name: "剧情总结",
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [{ key: "story_recap", name: "剧情回顾", fieldKeys: ["summary", "details"] }],
      },
      description: "",
      prompt:
        "每轮在新增纪要前查询此前已保存、所属总结为空的纪要：conditions 使用 field=plot_summary、op=equals、value=null，orderBy 使用 field=$created_at、direction=asc，paging 使用 page=1、pageSize=20；系统字段不放入 fields 投影。确认 total 至少 20 后，选最早 15 条生成一条总结，保留其余至少 5 条；相同创建时间沿用查询返回顺序。未满 20 条时跳过总结；本批新建纪要不计入门槛或来源，每批最多新建一条。\n先保存所选 15 条来源的记录 ID，再逐条阅读正文，依据这些纪要撰写。创建总结后，在同一提案中将全部 15 条来源的所属总结设为新总结的临时引用；核对恰好关联这 15 条，排除遗漏、重复及本批新增来源，再预览并提交。原始纪要保留。后续纪要另组总结，来源纠错或补漏时同步修订对应总结，无需等待自然剧情阶段结束。",
      enabled: true,
      displayStrategy: {
        type: "field",
        fieldKey: "summary",
      },
      fields: [
        {
          key: "summary",
          name: "概述",
          type: "short_text",
          required: true,
          prompt: "一句话概括本组纪要的核心事件与变化，不加评价。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 100,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "start_time",
          name: "开始时间",
          type: "datetime",
          required: false,
          prompt:
            "取所选 15 条来源纪要中最早的已知开始时间；全部未知则留空，不重新估算。回忆与当前叙事的时间关系在正文交代。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "end_time",
          name: "结束时间",
          type: "datetime",
          required: false,
          prompt:
            "逐条比较所选 15 条来源纪要的结束时间，未填结束的使用其开始时间，取最晚的已知值；全部未知则留空。须覆盖全部来源，跨日及回忆片段均纳入比较，不填预计值。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "details",
          name: "总结",
          type: "long_text",
          required: true,
          prompt:
            "连贯回顾起因、关键行动、人物选择、关系转折、结果与遗留影响，保留影响后续的承诺、约定、秘密、冲突及归属和未解决问题。压缩日常，必要原话可少量保留；直接依据所选纪要，纠错时按需查原文，不仅凭旧总结反复压缩。 写作参考：通常 500～1000 字，内容较少时可更短。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 2000,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "plot_recap",
      name: "前情提要",
      description: "一条累计提要，压缩较早的剧情总结，保留仍影响后续的主线与因果。",
      prompt:
        "每批首次调用工具用 query_sql 原样执行下面的候选查询。它按创建时间和稳定标识排序，跳过已覆盖的总结，保留最新两条，最多返回三条待合并的连续来源。\n" +
        `\`\`\`sql\n${recapCandidatesSql}\n\`\`\`\n` +
        "有候选就先读取完整旧提要，按顺序合并候选，用一次 mutate 创建或更新正文和已覆盖至，写入成功后再处理其他表。全表只维护一条，有旧记录时更新原记录；提要或边界失效时按候选从头重建。已覆盖至填写实际纳入的最后一条候选的 record_id。\n零行时直接处理剧情，保留提要及其引用。事务内新建总结后，若本批合并未满三条，可复查并仅取新结果中剩余额度内的最早候选。积压留给后续批次。保留原总结和纪要。\n已覆盖的总结或其来源纪要有明确的纠错、补漏或重新分组证据时，核对受影响的来源，修订对应总结并同步修正提要。只纠错时保留原有有效边界。",
      enabled: true,
      displayStrategy: { type: "template", template: "前情提要（截至 {covered_summary}）" },
      fields: [
        {
          key: "details",
          name: "提要正文",
          type: "long_text",
          required: true,
          prompt:
            "严格依据来源写连贯的累计提要。保留主线、人物关键选择、关系转折、承诺、秘密的归属、未解决冲突与因果。保留人物认知的归属和范围，不把一人的判断、猜测或所知扩为同学等群体的意见。合并重复和日常过程，保留仍成立的早期信息，按证据局部纠错。禁止用“前略”“同前”等代替旧事实。写作参考：通常 1000～1500 字，内容较少时可更短。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 2000,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "covered_summary",
          name: "已覆盖至",
          type: "single_reference",
          required: false,
          prompt: "引用提要已连续覆盖的最后一条剧情总结，包含该条；和正文同步写入。",
          enabled: true,
          options: [],
          referenceTableKey: "plot_summaries",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
    {
      key: "information_gap",
      name: "信息差",
      description: "重要事实在人物之间的认知差异，包括秘密、误解、怀疑与部分知情。",
      prompt:
        "只记录会持续影响人物重要选择、信任、关系边界或行动的认知差异，不枚举日常琐事和所有未知事项。同一重要事实维护一条记录，分别说明相关人物的认知；创建前结合事实和人物查询旧记录，不按知情方、不知情方或每次互动拆成多条。\n读者或叙述者知道不代表人物知道；未出场、未发言不证明不知情。听说、怀疑、相信与确认分别表述，人物说法只证明其说过，内容真伪按证据判断；不推定动机、误解、信息传播或未来揭晓。\n每批出现告知、目击、发现证据或误会解除等认知变化时，读取相关记录，保留事实与仍成立的各方认知，只更新受影响部分。重复隐瞒、利用已有秘密开玩笑或再次表现相同误解，未改变认知时不更新。认知现状保持当前快照，不追加互动过程、对白和逐次揭晓流水；过程写纪要，重要关系变化同步关系表。\n认知差异仍有持续影响时为有效；相关人物关键认知已对齐时为已消除；原认知差异被证据否定或不再有追踪价值时为已失效。结束后保留记录及必要的结束原因，不为结尾再建一条。事实纠错不代表人物已经获知，只有有据的认知变化才更新相应人物；纠错后认知差异仍成立则继续有效。",
      enabled: true,
      displayStrategy: { type: "field", fieldKey: "name" },
      vectorIndex: {
        enabled: true,
        updateMode: "automatic",
        groups: [
          {
            key: "knowledge_gap",
            name: "事实与认知差异",
            fieldKeys: ["name", "fact", "related_characters", "knowledge"],
          },
        ],
      },
      fields: [
        {
          key: "name",
          name: "名称",
          type: "short_text",
          required: true,
          prompt:
            "简短、稳定地标识同一事实的认知差异，如“陈谦文知晓方亦楷的表白”；不写章节名，不随最新互动反复改名。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 60,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "fact",
          name: "事实",
          type: "long_text",
          required: true,
          prompt:
            "简述正文已经确认的实际情况，必要时注明时间与影响理解的不确定性；真伪未知时只记录已确认的说法及其归属。保留理解认知差异必需的信息，不写事件完整经过，不将传闻、猜测和人物误解写成事实。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 400,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "related_characters",
          name: "相关人物",
          type: "multi_reference",
          required: false,
          prompt:
            "引用知情、不知情、误解、怀疑或部分知情且其认知会影响剧情的人物；须有证据支持对应认知，不为未出场人物补全未知名单。",
          enabled: true,
          options: [],
          referenceTableKey: "characters",
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "knowledge",
          name: "认知现状",
          type: "long_text",
          required: true,
          prompt:
            "按“人物名：目前知道什么、不知道什么、误解或怀疑什么”分别简述，有证据才写；可表达只知部分、听说但不信，以及不知道他人已经知情。只保留影响剧情的认知结论，不逐场记录试探、玩笑、动作和对白。无变化则保留，发生变化时局部替换对应人物的认知，不持续 append 认知历史；结束时简述认知对齐或失效原因，过程留在纪要。",
          enabled: true,
          options: [],
          referenceTableKey: null,
          maxChars: 600,
          valuePattern: null,
          valuePatternMessage: null,
        },
        {
          key: "status",
          name: "状态",
          type: "single_select",
          required: true,
          prompt:
            "有效：仍有值得持续记忆的认知差异；已消除：相关人物关键认知已对齐；已失效：原认知差异被证据否定或已无追踪价值。按证据更新，不因人物暂时离场或未再次提及就结束。",
          enabled: true,
          options: ["有效", "已消除", "已失效"],
          referenceTableKey: null,
          maxChars: null,
          valuePattern: null,
          valuePatternMessage: null,
        },
      ],
    },
  ],
};
