/** 轻量级 AI 机器人元数据（不含 40KB 卡组卡号表，供首屏 Agent 外观壳同步读取） */
export interface AIBotMeta {
  deck: string;
  name: string;
  label: string;
}

// 与 aiBots.json 的机器人顺序及标识严格保持一致，零外部卡组文件导入。
export const aiBotMetas: readonly AIBotMeta[] = [
  { deck: "Rainbow", name: "梦前菜菜", label: "通常怪兽" },
  { deck: "Toadally Awesome", name: "伊芙·墨菲", label: "饼蛙" },
  { deck: "Dragunity", name: "石砂原奈绪", label: "龙骑兵团" },
  { deck: "Rank V", name: "鸣野凪子", label: "五阶超量" },
  { deck: "Zexal Weapons", name: "绫濑亚梦", label: "异热同心武器" },
  { deck: "Level VIII", name: "埃莉丝·科菲", label: "八星同调" },
  { deck: "HeroBeat1103", name: "宫水真白", label: "英雄 Beat 1103" },
  { deck: "Dragun", name: "蓝叶雾叶", label: "超魔导龙骑士" },
  { deck: "Brave", name: "神代心春", label: "勇者" },
  { deck: "Witchcraft", name: "白雪安娜", label: "魔女术" },
  { deck: "Exosister", name: "玻名城夏爱", label: "驱魔姐妹" },
  { deck: "Blue-Eyes", name: "下垣鸣海凛央奈", label: "青眼" },
  { deck: "Zoodiac", name: "城崎千夏", label: "十二兽" },
  { deck: "Rank8", name: "二叶柚实", label: "八阶超量" },
  { deck: "Lightsworn", name: "音羽真寻", label: "光道" },
  { deck: "MokeyMokey", name: "有栖川蓝子", label: "悠悠" },
  { deck: "MokeyMokeyKing", name: "有栖川蓝子", label: "悠悠王" },
  { deck: "SkyStriker", name: "濑名歌铃", label: "闪刀姬" },
  { deck: "Orcust", name: "薇薇安·伊文捷琳", label: "自奏圣乐" },
  { deck: "Salamangreat", name: "海伦·薇萨拉兹", label: "转生炎兽" },
  { deck: "Ryzeal", name: "糖歌", label: "雷火沸动" },
  { deck: "Maliss", name: "雾切玲奈", label: "码丽丝" },
  { deck: "BE2025", name: "星宫时子", label: "青眼 2025" },
  { deck: "SacredBeast", name: "艾丽娅", label: "三幻魔" },
  { deck: "Yosenju", name: "鹭泽由依", label: "妖仙兽" },
  { deck: "Qliphort", name: "十十六木花奏子", label: "机壳" },
  { deck: "Trickstar", name: "七草一花", label: "淘气仙星" },
  { deck: "Altergeist", name: "凯瑟琳·罗森塔尔", label: "幻变骚灵" },
  { deck: "Labrynth", name: "珠洲岛拓海", label: "拉比林斯" },
  { deck: "Yubel", name: "夏洛特·格雷", label: "于贝尔" },
  { deck: "Apophis", name: "蚀影", label: "阿匹卜" },
  { deck: "Archfiend", name: "枣宫子", label: "恶魔" },
  { deck: "Enneacraft", name: "木村有容", label: "创星械" },
  { deck: "Pumpking", name: "古本峻平", label: "南瓜王" },
  { deck: "ST1732", name: "水晶艾蕾娜", label: "ST1732" },
  { deck: "PureWinds", name: "早见虹羽", label: "纯风" },
  { deck: "Burn", name: "星希花音", label: "削血" },
  { deck: "Frog", name: "浅见空子", label: "青蛙" },
  { deck: "Horus", name: "佐佐木茜", label: "荷鲁斯" },
  { deck: "Chaos408", name: "三瓶枫子", label: "混沌 408" },
  { deck: "Monarch506", name: "樱守美羽", label: "帝 506" },
  {
    deck: "LightswornShaddoldinosour",
    name: "晴海夏佳",
    label: "光道影依恐龙",
  },
  { deck: "DarkMagician", name: "椎名咪玉", label: "黑魔术师" },
  {
    deck: "BlueEyesMaxDragon",
    name: "克里斯汀·罗森塔尔",
    label: "青眼混沌极龙",
  },
  { deck: "Phantasm", name: "白鸟芽衣", label: "幻煌龙" },
  {
    deck: "GrenMajuThunderBoarder",
    name: "八宫一月",
    label: "红莲魔兽雷王",
  },
  { deck: "ChainBurn", name: "浅仓纱花", label: "连锁削血" },
  { deck: "FamiliarPossessed", name: "黑崎智秋", label: "凭依装着" },
  { deck: "TimeThief", name: "砂冢明音", label: "时间潜行者" },
  { deck: "ThunderDragon", name: "空鸽子", label: "雷龙" },
  { deck: "Kashtira", name: "朝比奈千夜", label: "俱舍怒威族" },
  { deck: "Tearlaments", name: "露卡希娅", label: "珠泪哀歌族" },
  { deck: "Zefra", name: "二宫爱丽丝", label: "神数" },
  { deck: "Swordsoul", name: "时谷彼方", label: "相剑" },
  { deck: "Dogmatika", name: "三水小雪", label: "教导" },
  { deck: "Albaz", name: "鹫见花火", label: "烙印" },
  { deck: "SuperheavySamurai", name: "宫水静香", label: "超重武者" },
  { deck: "MalissOCG", name: "紫苑兰舞", label: "码丽丝 OCG" },
  { deck: "Neko", name: "楠木明绘", label: "猫" },
  { deck: "RadiantTyphoon", name: "霞泽天马", label: "绚岚" },
  { deck: "ChaosRitual", name: "尤娜·希斯", label: "混沌仪式" },
  { deck: "Nekroz", name: "白石唯", label: "影灵衣" },
  { deck: "Blackwing", name: "神崎春瑚", label: "黑羽" },
  { deck: "CyberDragon", name: "樱庭小梅", label: "电子龙" },
  { deck: "Evilswarm", name: "淡野美妙子", label: "入魔" },
  { deck: "Gravekeeper", name: "璃池樱空", label: "守墓" },
  { deck: "Graydle", name: "月白五十铃", label: "灰篮" },
  { deck: "MathMech", name: "诺玛·林斯科特", label: "斩机" },
];

/** 返回独立的机器人元数据副本列表，避免调用方原地修改污染内部常量 */
export function listAIBotMetas(): AIBotMeta[] {
  return aiBotMetas.map(({ deck, name, label }) => ({ deck, name, label }));
}

export function getAIPassword(bot?: Pick<AIBotMeta, "deck" | "name">): string {
  if (!bot) return "AI";
  // 优先使用唯一的卡组标识，区分同名角色。超长标识改用角色名，
  // 为 YGOPro 房间密码的 20 个 UTF-16 码元保留一个结尾空字符。
  const identifier = bot.deck.length <= 16 ? bot.deck : bot.name;
  return `AI#${identifier}`;
}
