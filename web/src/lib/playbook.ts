/**
 * Built-in bilingual (EN / ZH) field manual for Edge Greeks Lab modules.
 * Pure static frontend copy: zero backend changes and zero API requests.
 */

export type PlaybookLang = "en" | "zh";

export interface PlaybookCopy {
  title: string;
  tag: string;
  whatItIs: string;
  watchFor: string;
  howToUse: string;
  avoidWhen: string;
  limits: string;
  reference: string;
}

export interface PlaybookSection {
  id: string;
  group: "terrain" | "dynamics" | "pricing" | "ops";
  views?: string[];
  en: PlaybookCopy;
  zh: PlaybookCopy;
}

export const PLAYBOOK_SECTIONS: PlaybookSection[] = [
  {
    id: "live_map",
    group: "terrain",
    views: ["map"],
    en: {
      title: "Live Map (GEX)",
      tag: "Class 4 OI",
      whatItIs: "Strike-by-strike modeled gamma exposure built from prior-session OCC open interest.",
      watchFor: "Spot relative to Gamma Flip (positive = dampening, negative = amplifying) and largest Call/Put Walls.",
      howToUse: "Above Flip, favor mean-reversion around major walls; below Flip, respect wider swings and momentum breaks.",
      avoidWhen: "Macro shocks (CPI, FOMC) or heavy 0DTE directional sweeps where real dealer sign can invert.",
      limits: "Assumes dealers are long calls (+1) and short puts (-1); 0 to 7 DTE window within +-10% display band.",
      reference: "SqueezeMetrics GEX white paper; SpotGamma glossary",
    },
    zh: {
      title: "Live Map (GEX 地形图)",
      tag: "第 4 类 OI",
      whatItIs: "基于上一交易日 OCC 未平仓合约 (OI) 计算的各行权价 Gamma 敞口柱状分布。",
      watchFor: "现价相对 Gamma Flip 的位置 (上方正 Gamma 偏震荡收敛，下方负 Gamma 波动放大) 以及最大 Call/Put Wall。",
      howToUse: "在 Flip 上方重点看大墙附近的回踩/承接与钉住效应；在 Flip 下方警惕破位加速，减少逆势抄底。",
      avoidWhen: "CPI/FOMC 等突发宏观事件或极端 0DTE 单边资金日，真实做市商多空方向可能与假设相反。",
      limits: "固定假设做市商做多 Call (+1)、做空 Put (-1)；仅覆盖 0 至 7 DTE，展示范围 +-10%。",
      reference: "SqueezeMetrics GEX 白皮书; SpotGamma 术语表",
    },
  },
  {
    id: "contour_matrix",
    group: "terrain",
    views: ["board"],
    en: {
      title: "Contour Matrix",
      tag: "GEX | VEX | Align",
      whatItIs: "Multi-expiry heatmap showing net GEX, VEX (vanna), and GEX-VEX directional alignment per strike.",
      watchFor: "Cross-expiry bright clusters (stronger magnets), Align agreement, and genuine 0DTE delta% pills.",
      howToUse: "Use GEX to locate big strikes, VEX to see how IV shifts move hedges, and Align to spot structurally reinforced zones.",
      avoidWhen: "Treating hatched/missing cells or 'OI=0 Vol fallback' cells as equally sturdy as multi-day OI walls.",
      limits: "0DTE contracts with T < 0.5h clamp vanna to 0 to prevent late-day 1/sqrt(T) spikes.",
      reference: "OIC Greeks guide; SpotGamma Vanna & Charm notes",
    },
    zh: {
      title: "Contour Matrix (多到期矩阵)",
      tag: "GEX | VEX | Align",
      whatItIs: "横轴看日期、纵轴看行权价的多到期净 GEX、VEX (Vanna) 与同向共振 (Align) 热力图。",
      watchFor: "多日共振的高亮行权价、GEX 与 VEX 同向 (Align) 的稳固区，以及 0DTE 列内嵌的真实变化百分比胶囊。",
      howToUse: "先用 GEX 找大墙，再切 VEX 看隐波涨跌会触发买入还是卖出对冲，最后用 Align 确认高共振关键位。",
      avoidWhen: "将缺失斜线格或 OI=0 Vol fallback 兜底格等同于经过多日沉淀的强 OI 大墙。",
      limits: "0DTE 剩余时间低于 0.5 小时时 vanna 归零，避免尾盘除零失真。",
      reference: "OIC Greeks 指南; SpotGamma Vanna & Charm 资料",
    },
  },
  {
    id: "split_dealer",
    group: "terrain",
    views: ["split"],
    en: {
      title: "Split & Dealer Chart",
      tag: "Primary Desk",
      whatItIs: "Viewport-fitted command desk pairing Contour Matrix (left) with Dealer Chart candles and linked levels (right).",
      watchFor: "Price reacting around KING, ATM, Flip, and Top -GEX lines; switch OI | +Vol to compare intraday activity heat.",
      howToUse: "Hover or click any strike in either pane to pin and link both views. Use as the default intraday watch screen.",
      avoidWhen: "Reading +Vol net sign as true dealer inventory (round-trip trades are counted twice, no trade-side data).",
      limits: "Default OI mode stays static terrain; Node Dynamics delta badges remain OI-based even when +Vol is active.",
      reference: "Unusual Whales GEX methodology tiers",
    },
    zh: {
      title: "Split & Dealer Chart (分屏指挥台)",
      tag: "日常主屏",
      whatItIs: "左侧多到期等高线矩阵 + 右侧 K 线关键位联动图表，适合实盘常驻盯盘。",
      watchFor: "K 线在 KING、ATM、Flip、Top -GEX 水平线处的承接或突破反应；按需切换 OI | +Vol 观察日内活跃度。",
      howToUse: "悬停或点击任一侧行权价即可双向锁定联动；先定大结构位，再等价格到达后结合盘口确认。",
      avoidWhen: "把 +Vol 净正负号当成做市商真实净底仓 (无买卖方向且开平仓往返交易重复计数)。",
      limits: "OI 模式为静态地形；切到 +Vol 时左侧节点速度 Δ 与角色仍按 OI 口径计算。",
      reference: "Unusual Whales GEX 方法论分级说明",
    },
  },
  {
    id: "dynamic_nodes",
    group: "dynamics",
    views: ["session", "profiles", "pane"],
    en: {
      title: "Dynamic Nodes & Velocity",
      tag: "60m Ring",
      whatItIs: "Automatic node roles (KING, Gatekeeper, G+, G-, ATM), rolling d1m/5m/15m/1h velocity, Movers strip, and Halo dots.",
      watchFor: "Which strike holds KING, whether key nodes are building, fading, or flipping sign across multiple windows.",
      howToUse: "Use All | Top 20 | Key to declutter. Watch Movers when market drifts to spot where repricing pressure migrates.",
      avoidWhen: "Right after the open or after data gaps when short rolling windows are still warming up (unavailable).",
      limits: "In-memory 60m live RTH ring only; modeled/ETH frames never enter velocity calculations.",
      reference: "Intraday static-OI repricing dynamics",
    },
    zh: {
      title: "Dynamic Nodes (动态节点与速度)",
      tag: "60 分钟滚存环",
      whatItIs: "自动标注 KING、Gatekeeper、G+、G-、ATM 角色，并基于内存 60 分钟实盘环计算 Δ1m/5m/15m/1h 变化速度。",
      watchFor: "KING 主磁铁归属、关键节点是在增强 (building)、衰减 (fading) 还是翻号 (flip)，以及多窗共振 Halo 圆点。",
      howToUse: "可用 All | Top 20 | Key 过滤噪声；盘中行情切换时盯 Movers 条，观察重定价压力向哪一档迁移。",
      avoidWhen: "刚开盘或断流恢复后短窗样本不足时，不要强行解读缺失的速度值。",
      limits: "仅记录 RTH 实盘实时帧；建模帧与盘后 ETH 帧绝不进入速度计算。",
      reference: "固定 OI 盘中重定价观察框架",
    },
  },
  {
    id: "charm_basins",
    group: "dynamics",
    en: {
      title: "Charm Basins (Basins)",
      tag: "U(S) Field",
      whatItIs: "1D passive futures hedge force field F_charm(S) integrated into effective potential U(S) across the chain.",
      watchFor: "Cyan MAG lines (attractor valleys, dF/dS < 0), magenta REP lines (repeller ridges, dF/dS > 0), and net/gross ratio.",
      howToUse: "Toggle Basins in Dealer Chart. Near MAG, decay flows tend to pull price back; near REP, small pushes can escape fast.",
      avoidWhen: "Net/gross ratio is very low (heavy multi-leg cancellation like iron condors) or the amber 0.5h clamp badge is active.",
      limits: "Uses r = q = 0, CHARM_MIN_T_H = 0.5h floor, and dealer long-call/short-put sign assumption. Zero extra /chains calls.",
      reference: "MenthorQ / SpotGamma Vanna & Charm primers",
    },
    zh: {
      title: "Charm Basins (势能场)",
      tag: "U(S) 剖面",
      whatItIs: "将全链期权 Charm (时间衰减引起的 Delta 变化) 对冲流视作一维力场 F(S)，积分得到有效势能曲线 U(S)。",
      watchFor: "青色 MAG 磁吸谷底 (dF/dS < 0)、品红 REP 排斥脊 (dF/dS > 0) 以及底部净总比 N/G%。",
      howToUse: "在 Dealer Chart 右上角开启 Basins 开关。靠近 MAG 时易受时间衰减拉回；踩在 REP 上小失衡易滑向一侧。",
      avoidWhen: "N/G% 很低 (如 Iron Condor 多腿抵消后推力微弱)，或尾盘 30 分钟内出现 0.5h 截断提示时。",
      limits: "基于 r = q = 0、0.5 小时时间下限与做市商多 Call 空 Put 假设；复用缓存链，0 额外拉取。",
      reference: "MenthorQ / SpotGamma Vanna & Charm 科普",
    },
  },
  {
    id: "centers",
    group: "dynamics",
    views: ["centers"],
    en: {
      title: "Exposure Centers",
      tag: "Trajectory",
      whatItIs: "Time series of GEX- and VEX-weighted price centers (Top P25 default or Full) with +-1 sigma dispersion bands.",
      watchFor: "The 09:30 to 09:45 ET Opening Window anchor box and whether the center steadily migrates above or below it.",
      howToUse: "Rising centers confirm structural drift higher even through noisy pullbacks; flat centers favor range trading.",
      avoidWhen: "Outside RTH (pre-market, closed, ETH), when the chart shows frozen or EOD single-point reference snapshots.",
      limits: "Persisted daily as atomic centers.json for RTH live frames only; zero extra /chains requests.",
      reference: "Intraday exposure centroid tracking",
    },
    zh: {
      title: "Exposure Centers (暴露重心轨迹)",
      tag: "日内漂移",
      whatItIs: "按 GEX 与 VEX 敞口加权的价格重心时间序列 (默认 Top P25，可切 Full)，附 +-1σ 离散带。",
      watchFor: "09:30-09:45 ET 开盘锚框，以及此后重心是否持续稳定地脱离锚框上移或下移。",
      howToUse: "回调中重心仍稳步上移通常说明结构偏多支撑未破；重心横走则更适合区间思路。",
      avoidWhen: "盘前、休市或 ETH 时段，界面仅展示冻结记录或 EOD 单点快照作为昨日参考。",
      limits: "仅在 RTH 实盘期间原子写入 centers.json；零额外 /chains 请求。",
      reference: "敞口重心日内迁移追踪",
    },
  },
  {
    id: "prob_cone",
    group: "pricing",
    en: {
      title: "Probability Cone (Cone)",
      tag: "Implied Range",
      whatItIs: "Skew-adjusted forward lognormal distribution projected onto the RTH trading-hour clock (+30m / +1h / Close).",
      watchFor: "P25-75 core band for typical movement and P10-90 outer band for stretched intraday excursions.",
      howToUse: "Toggle Cone in Dealer Chart to judge risk/reward before chasing breakouts and to frame realistic intraday targets.",
      avoidWhen: "Reading the cone as a directional forecast. It reflects option-priced uncertainty, not where price must go.",
      limits: "Derived strictly from cached chain IV and 25-delta skew (zero dealer-sign assumption).",
      reference: "Cboe Options Institute implied move framework",
    },
    zh: {
      title: "Probability Cone (前瞻概率锥)",
      tag: "隐含区间",
      whatItIs: "基于当前隐含波动率与 25Δ 偏度，按美股 RTH 交易时钟向右投影的对数正态区间 (+30m / +1h / 收盘)。",
      watchFor: "P25-75 常态核心带与 P10-90 极端边界带，对比当前位置是否已经接近边界。",
      howToUse: "在 Dealer Chart 开启 Cone，用来评估追高/杀跌性价比以及设置合理的日内止盈目标。",
      avoidWhen: "误以为概率锥是“方向预测”。它只表达期权市场对波动幅度的客观定价。",
      limits: "完全由真实报价 IV 与偏度推导，不依赖做市商多空方向假设。",
      reference: "Cboe Options Institute 隐含波动框架",
    },
  },
  {
    id: "vol_panel",
    group: "pricing",
    views: ["vol"],
    en: {
      title: "Volatility Panel",
      tag: "No Sign Guess",
      whatItIs: "Assumption-free market volatility suite: IV term structure, 25-delta skew, RV20/VRP, horizon moves, and IV Rank.",
      watchFor: "Contango vs Backwardation regime, positive vs negative VRP (IV - RV20), and skew richness (Put - Call).",
      howToUse: "Use horizon moves to size stops/targets; high VRP + high IV Rank signals expensive options, low suggests cheap gamma.",
      avoidWhen: "Ignoring proxy labels (*) on 30D/3M horizon moves or misreading IV Rank before 20 sessions are archived.",
      limits: "Cached chain covers 0 to 7 calendar days; IV Rank builds daily in local data/vol_history.db (min 20 sessions).",
      reference: "Euan Sinclair, Volatility Trading; Cboe Options Institute",
    },
    zh: {
      title: "Volatility Panel (波动率面板)",
      tag: "零仓位假设",
      whatItIs: "纯客观市场定价面板：包含 IV 期限结构、25Δ 偏度、RV20/VRP、各期限预期波动与 IV Rank。",
      watchFor: "期限结构升水 (Contango 常态) 还是贴水 (Backwardation 恐慌)、VRP 正负，以及 Put 相对 Call 的偏度。",
      howToUse: "用各期限预期波动校准止损/目标幅度；VRP 与 IV Rank 偏高代表期权昂贵，偏低则留意低波蓄势。",
      avoidWhen: "忽略 30D*/3M* 的 √T 代理星号，或在本地归档不足 20 个交易日时强读 IV Rank。",
      limits: "缓存链仅覆盖 0 至 7 个自然日；IV Rank 依赖本地 vol_history.db 持续累积。",
      reference: "Euan Sinclair《Volatility Trading》; Cboe Options Institute",
    },
  },
  {
    id: "varswap",
    group: "pricing",
    en: {
      title: "VarSwap (~XD) & Skew Prem",
      tag: "1/K^2 Weight",
      whatItIs: "Model-free 1/K^2 variance-swap IV on the same near-term expiry as reference ATM IV, plus Skew Prem = VarSwap - ATM.",
      watchFor: "Elevated Skew Prem indicates traders are aggressively bidding OTM downside put tails beyond what ATM IV shows.",
      howToUse: "Track relative changes session to session alongside 25-delta skew to gauge real tail-risk pricing.",
      avoidWhen: "Calling it '30D VIX', or comparing across days when 'wing cut' flags chain-edge truncation.",
      limits: "r = 0.0 parity forward, Cboe double-zero-bid truncation, >= 4 valid wings per side, +-20% strike band.",
      reference: "Cboe VIX White Paper (model-free variance formula)",
    },
    zh: {
      title: "VarSwap (~XD) & Skew Prem",
      tag: "1/K^2 权重",
      whatItIs: "与参考 ATM IV 同到期的无模型 1/K^2 加权方差互换波动率，以及 Skew Prem = VarSwap - ATM。",
      watchFor: "Skew Prem 明显走高，代表市场正在积极溢价抢购虚值 Put 尾部保护 (单一 ATM IV 看不出)。",
      howToUse: "与 25Δ Skew 结合横向观察，衡量当下尾部恐慌定价是否异常偏贵。",
      avoidWhen: "把它误称为“30D VIX”，或在出现 wing cut (边界截断提示) 时直接做绝对值跨日硬比。",
      limits: "r = 0.0 平价近似、双零 bid 截断、单侧至少 4 档、受限于 +-20% 链范围。",
      reference: "Cboe VIX 白皮书 (无模型方差公式)",
    },
  },
  {
    id: "sigma_ruler",
    group: "pricing",
    en: {
      title: "Topbar Sigma Ruler",
      tag: "1D Move",
      whatItIs: "Today's move from prior close expressed in units of the 1-day implied standard deviation (Move: +-X.XX sigma).",
      watchFor: "Inside +-0.5s is typical intraday noise; approaching +-1.0s to 1.5s signals much of the priced move is spent.",
      howToUse: "Quick sanity check before adding late momentum entries so you avoid chasing exhausted moves.",
      avoidWhen: "Assuming price cannot exceed 2s on event days or forgetting overnight gaps consume part of the 1s budget.",
      limits: "Computed from prev_close and cached near-term ATM IV; tagged ETH when outside regular hours.",
      reference: "Standard 1D implied move normalization",
    },
    zh: {
      title: "Topbar Sigma 波动尺子",
      tag: "日内量尺",
      whatItIs: "把今日相对昨收 (prev_close) 的涨跌幅折算成“几个 1 日隐含标准差”(Move: +-X.XXσ)。",
      watchFor: "+-0.5σ 内属正常日内噪音；逼近或突破 +-1.0σ 至 1.5σ 时说明当日大半隐含波动已被消耗。",
      howToUse: "追单前扫一眼顶栏：避免在已经透支 1.5σ 之后情绪化追高或杀跌。",
      avoidWhen: "事件日极端行情仍会突破 2σ；跳空开盘会提前吃掉一部分 σ 额度。",
      limits: "基于 prev_close 与缓存近端 ATM IV；盘后/夜盘标注 ETH。",
      reference: "日内 1σ 隐含幅度归一化方法",
    },
  },
  {
    id: "guard",
    group: "ops",
    en: {
      title: "Local Alert Guard (Guard)",
      tag: "Zero API",
      whatItIs: "Client-side pacing assistant watching Wall Proximity, Velocity (including sign flips), and Sigma Breach.",
      watchFor: "Shield status chip, active suppression pill (closed / ETH / EOD / stale), and non-blocking toast stack.",
      howToUse: "Pick a preset (Conservative / Balanced / Active), optionally enable voice TTS, and let Guard pull you back to the screen.",
      avoidWhen: "Treating alert toasts as automated trade triggers. Always verify candles and structure manually.",
      limits: "Runs purely in-browser with cooldowns and hysteresis; demo self-test sends synthetic notifications only.",
      reference: "Edge Greeks Lab local guardrail engine",
    },
    zh: {
      title: "Guard (本地哨兵告警)",
      tag: "零额外请求",
      whatItIs: "纯前端监控助手，自动盯防贴近大墙 (Wall)、节点异动/翻号 (Velocity/Flip) 与突破 σ 阈值 (Sigma)。",
      watchFor: "顶栏盾牌状态、静默防骚扰提示 (休市/ETH/EOD/过期) 以及右下角非阻塞提醒卡片。",
      howToUse: "按交易风格选择 Conservative / Balanced / Active 预设，可按需开启语音播报，解放盯盘注意力。",
      avoidWhen: "把告警通知直接当成下单指令；每次回到屏幕仍需结合 K 线与盘口人工确认。",
      limits: "完全在浏览器本地运行并带冷却与滞回；Demo 自测按钮仅发送模拟通知。",
      reference: "Edge Greeks Lab 本地守卫引擎",
    },
  },
];

export const PLAYBOOK_GROUPS: Record<PlaybookSection["group"], { en: string; zh: string }> = {
  terrain: { en: "Spatial Terrain", zh: "空间地形" },
  dynamics: { en: "Intraday Dynamics", zh: "动态演化" },
  pricing: { en: "Market Pricing (No Sign)", zh: "客观定价 (零假设)" },
  ops: { en: "Desk Alerts", zh: "盯盘工具" },
};

export const PLAYBOOK_UI = {
  en: {
    drawerTitle: "Module Guide & Playbook",
    openBtn: "Guide",
    openTitle: "Open bilingual module guide and trading playbook",
    tierTitle: "Data Methodology Tier",
    tierBody:
      "This terminal runs on Class 4 (OCC Open Interest) plus optional +Vol (unsigned intraday volume) and assumption-free option pricing. It does not claim institutional CBOE dealer-attributed inventory (Class 1) or OPRA directionalized tick flow (Class 2).",
    labels: {
      whatItIs: "What it is",
      watchFor: "What to look for",
      howToUse: "How to use it",
      avoidWhen: "When NOT to trust it",
      limits: "Data limits",
      reference: "Reference",
    },
    activeBadge: "Current view",
    workflowTitle: "Quick Live Routine",
    workflow: [
      "Pre-open: Check Volatility (VRP, Skew Prem, term structure) and yesterday's EOD walls.",
      "Intraday: Keep Split open with Cone (and optional Basins). Watch Sigma before chasing moves.",
      "Risk check: Confirm big OI levels with candle structure and remember +Vol is heat, not net inventory.",
    ],
  },
  zh: {
    drawerTitle: "模块速查与实战手册",
    openBtn: "Guide",
    openTitle: "打开中英双语模块指南与实战速查",
    tierTitle: "方法论定位说明",
    tierBody:
      "本项目属于第 4 类 (OCC 未平仓合约 OI) + 可选 +Vol (无方向日内成交量对照) + 零假设期权客观定价。不拥有付费 CBOE 做市商归因数据 (第 1 类) 或 OPRA 逐笔方向化流 (第 2 类)。",
    labels: {
      whatItIs: "一句话定位",
      watchFor: "盘中看什么",
      howToUse: "怎么用",
      avoidWhen: "什么时候别信",
      limits: "数据边界",
      reference: "参考资料",
    },
    activeBadge: "当前视图",
    workflowTitle: "三步盯盘流程",
    workflow: [
      "盘前: 先看 Volatility (期限结构、VRP、Skew Prem) 与昨日 EOD 关键大墙。",
      "盘中: 常驻 Split 分屏并按需开 Cone / Basins；追单前先扫顶栏 Sigma 尺子是否已透支。",
      "确认: 大墙与磁吸线只当战场地图，配合 K 线盘口做确认；切记 +Vol 只看热度不当净底仓。",
    ],
  },
} as const;

export function viewToPlaybookId(view: string): string {
  const hit = PLAYBOOK_SECTIONS.find((s) => s.views?.includes(view));
  return hit ? hit.id : "live_map";
}
