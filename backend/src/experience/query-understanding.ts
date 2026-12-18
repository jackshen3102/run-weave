export type ExperienceSearchMode = "default" | "tool_failure" | "prompt_submit";

// Local (< 0.2 ms) 1-to-1 bilingual & colloquial entity alias expansion rules.
// Appended strictly to `expandedQuery` only when a fault/diagnostic signal is present
// (never to `rawQuery`, and never injecting fault symptoms that the user did not mention).
const DOMAIN_EXPANSION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:听写|字幕转写|语音转文字)/iu, "youtube-reading 语音识别 ASR 音频转写"],
  [/(?:油管)/iu, "YouTube"],
  [/(?:远端机器|跳板机|跳板)/iu, "远程连接 SSH devbox remote-access"],
  [/(?:反向隧道|reverse\s+tunnel)/iu, "SSH 中转 relay"],
  [/(?:kerberos)/iu, "GSSAPI gssapi-with-mic"],
  [/(?:网页自动化)/iu, "Browser playwright"],
  [/(?:chrome\s+devtools\s+protocol|devtools\s+protocol)/iu, "Browser CDP"],
  [/(?:auth\s+cookies)/iu, "Cookie 登录态"],
  [/(?:历史排障|排障条目)/iu, "experience 经验学习 经验检索"],
  [/(?:常用命令)/iu, "快捷指令 quick input"],
  [/(?:命令行格子|命令行窗口|黑框)/iu, "终端 terminal 分屏"],
  [/(?:terminal\s+multiplexer)/iu, "tmux"],
  [/(?:独立审查|代码审查|审查员|审查代理)/iu, "独立评审 Review Agent Reviewer 代码 Review"],
  [/(?:周期性|自动化作业)/iu, "定时任务 scheduled tasks 后台任务"],
  [/(?:看门狗|task\s+watchdog)/iu, "任务监控 任务监督 task-supervision"],
  [/(?:苹果手机|iphone|手机端|手机客户端)/iu, "iOS 手机 原生 App 移动端"],
  [/(?:未读红点|红点数字)/iu, "推送网关 push gateway 角标汇总 统一未读"],
  [/(?:屏幕录像|关键截图)/iu, "录屏分析 代表帧 screen-analysis"],
  [/(?:\blark\s+(?:completion\s+)?alerts?\b)/iu, "飞书通知"],
  [/(?:\blark\b)/iu, "飞书 Feishu"],
  [/(?:远控|remote\s+screen\s+control)/iu, "RemoteDesk 远控 Host remote-desktop-host"],
  [/(?:闪黄灯)/iu, "warning 黄色告警"],
  [/(?:health\s+dashboard|服务监控面板)/iu, "服务状态 运行状态 runtime-status"],
  [/(?:收件箱)/iu, "成果收件箱 knowledge inbox"],
  [/(?:escape\s+sequence|program\s+status)/iu, "OSC 7501 终端状态协议 状态徽标"],
  [/(?:人工接管网页)/iu, "浏览器协助 browser assistance 人工接管"],
  [/(?:残留文字|没回车的|未提交草稿)/iu, "未提交输入 pendingUserInput 草稿保护"],
  [/(?:待办提醒|等你答复)/iu, "待答提问 attention question 路由"],
];

const POLITE_LEAD_IN_RE =
  /^(?:(?:你好|您好|嗨|请问|请|麻烦你|麻烦|帮我|帮忙|你|先|再|顺便)[，,、\s]*)+/u;

const DIAGNOSTIC_SYMPTOM_RE =
  /(?:报错|失败|异常|不通|连不上|打不开|卡死|卡住|卡在|卡顿|没响应|无响应|超时|冲突|缺失|丢失|丢字|吞掉|吞字|漏句|漏字|漏报|漏了|漏传|重复|印两遍|两遍|没继续|未继续|不发|发不出|没回传|未回传|放弃|不显示|不见了|找不着|找不到|消不掉|白屏|渲染不出|乱了|算乱了|对不上|点不动|正忙|被拒|打回|黄灯|告警|误报|暴涨|猛涨|接不上|拦着|挡住|干等|失效|不生效|挂了|崩了|死活|没搬过来|没这个选项|怀疑|明明[^。；\n]{1,28}(?:却|可就是|就是不|但)|居然停|太啰嗦|缺陷|怎么查|怎么核对|怎么确认|怎么追查|为什么|为何|排查|修复|故障|会被取消|还能搜出来|熔断|\b(?:error|errors|fail|failed|failure|timeout|timed\s+out|mismatch|missing|unavailable|untrusted|incompatible|hang|hangs|hung|stuck|frozen|empty|warning|warnings|aborted|exited|disagreed|compete|loses|redundant|crash|crashed|rejected|denied|refused|eisdir|enoent|eacces|eaddrinuse|econnrefused|etimedout|err_[a-z0-9_]+|sqlite_[a-z0-9_]+)\b|illegal\s+operation|retry\s+cap|never\s+renders|takes\s+over|without\s+killing|without\s+native|wrong\s+working\s+directory|instead\s+of\s+just|(?:报|错误|状态码|退出码|\b(?:http|status|code|exit|errno)\s*[:=]?)\s*(?:401|403|404|409|429|500|502|503|504|255)\b|\b(?:e404|401|403|404|409|500|502|503)\s+(?:not\s+found|forbidden|conflict|unauthorized|internal\s+server\s+error)\b)/iu;

const NON_DIAGNOSTIC_TASK_INTENT_RE =
  /(?:^(?:给[^，。；\n]{1,40}(?:新增|增加|加一个|加个|加一条|补充一个|添加一个|配一个)|在[^，。；\n]{1,40}(?:新增|增加|加一个|加个|加一条|补充一个|添加一个|用\s*localStorage\s*记住)|把[^，。；\n]{1,48}(?:改成|改为|调整为|扩大到|缩小到|翻译成|转换成|格式化成|重新排列|排整齐|合并成|改写成|清理干净|去重)|(?:新增|增加|加一个|加个|写一个|写一段|写一条|实现一个|做一个|补充一个|调整一下|起一个|统计|格式化|聊聊|讲讲|说说|介绍一下|科普一下|解释一下|梳理一下|查看一下|查看\s+[^\n]{1,40}(?:版本|名称|要求|配置|字段)))|(?:是怎么设计的|是如何设计的|有什么(?:理论)?区别|的常见类型|如何更换|怎么配跳板机|怎么判断当前进程))/iu;

export interface ExperienceQueryUnderstanding {
  isDiagnosticIntent: boolean;
  hasDiagnosticSignal: boolean;
  rawQuery: string;
  expandedQuery: string;
}

export function understandExperienceQuery(
  query: string,
  searchMode: ExperienceSearchMode = "default",
): ExperienceQueryUnderstanding {
  const rawQuery = query.trim();
  if (!rawQuery) {
    return {
      isDiagnosticIntent: false,
      hasDiagnosticSignal: false,
      rawQuery: "",
      expandedQuery: "",
    };
  }

  const strippedQuery = rawQuery.replace(POLITE_LEAD_IN_RE, "").trim();
  const hasDiagnosticSignal =
    searchMode === "tool_failure" || DIAGNOSTIC_SYMPTOM_RE.test(rawQuery);
  const looksRoutineNonDiagnostic =
    searchMode === "prompt_submit" &&
    strippedQuery.length > 0 &&
    NON_DIAGNOSTIC_TASK_INTENT_RE.test(strippedQuery) &&
    !hasDiagnosticSignal;
  const isDiagnosticIntent = !looksRoutineNonDiagnostic;

  // Never synthesize bilingual alias expansions when the user query carries no fault/diagnostic signal,
  // preventing casual topic discussions (e.g. "油管视频如何更换封面") from hallucinating fault anchors.
  if (!isDiagnosticIntent || !hasDiagnosticSignal) {
    return {
      isDiagnosticIntent,
      hasDiagnosticSignal,
      rawQuery,
      expandedQuery: rawQuery,
    };
  }

  const expansions: string[] = [];
  for (const [pattern, concepts] of DOMAIN_EXPANSION_RULES) {
    if (pattern.test(rawQuery)) {
      expansions.push(concepts);
    }
  }

  const expandedQuery =
    expansions.length > 0
      ? `${rawQuery}\n${expansions.join(" ")}`
      : rawQuery;

  return {
    isDiagnosticIntent: true,
    hasDiagnosticSignal: true,
    rawQuery,
    expandedQuery,
  };
}
