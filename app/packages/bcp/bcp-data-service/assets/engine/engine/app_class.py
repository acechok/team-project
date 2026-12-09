# -*- coding: utf-8 -*-
"""应用分类体系 + 名称标准化 + 应用名反向索引。

复刻火眼 GoldenEyes V4 归一化流程中的「AppClass → 图标分类」switch 与
「按应用名推算分类」（func[22170，84 条分类表）的能力，同时提供跨厂家
归并所需的应用名标准化与反向索引。

设计原则（来自多轮实证）：
- 名称归一化只做**确定性标准化**（去空格/全半角/大小写/常见版本后缀），
  **不做包含/子串模糊匹配**——子串匹配会引入跨应用误配（参见经验 1013167）。
- 反向索引是 norm_name → [BcpApp,...] 的多值列表；多命中时由调用方消歧，
  不在这里随意取 first。
- 分类推断（classify_by_name）用关键词子串是安全的——它只决定「大类」，
  不决定「具体是哪个应用」，误判代价远低于归并误判。
- bcpapp.json 当前不含 AppClass 字段，故第一期分类靠 classify_by_name 推断；
  后续若 bcpapp.json 补录 AppClass，可直接替换推断结果（预留接口）。
"""
import logging
import re
import unicodedata
from typing import Dict, List, Optional

logger = logging.getLogger(__name__)

# AppClass → (icon_name, icon_category)
# 复刻火眼 iconForClass switch（跳转表 0x141e169a0，17 分支）的语义。
# icon_category 用于前端按分类聚合展示；icon_name 是具体图标资源名。
APP_CLASS_ICONS: Dict[int, tuple] = {
    -1: ("unknown_app", "other"),       # 未知/兜底
    0:  ("baseinfo", "baseinfo"),       # 基础信息
    1:  ("im", "im"),                   # 即时通讯
    2:  ("mail", "mail"),               # 邮件
    3:  ("browser", "browser"),         # 浏览器
    4:  ("geo", "geo"),                 # 地图/位置
    5:  ("ecommerce", "ecommerce"),     # 电商
    6:  ("clouddisk", "clouddisk"),     # 云盘
    7:  ("other", "other"),             # 其他
    8:  ("download", "download"),       # 下载
    9:  ("game", "game"),               # 游戏
    10: ("news", "news"),               # 新闻
    11: ("safe", "safe"),               # 安全
    12: ("video", "video"),             # 视频
    13: ("system_app", "system"),       # 系统预装应用（设置/相机/日历等，无 BcpApp 的自带应用）
}
DEFAULT_APP_CLASS = -1
DEFAULT_ICON = APP_CLASS_ICONS[DEFAULT_APP_CLASS]  # ("unknown_app", "other")

# 末尾常见版本/渠道后缀（标准化时剥离，利于跨版本/渠道归并）。
# 只剥离出现在末尾的、明确的版本词，避免误删应用名主体。
_VERSION_SUFFIX_RE = re.compile(
    r"(?:官方|正式|极速|精简|轻量|青春|老年|国际|海外|国内|内测|体验|测试|"
    r"hd|lite|pro|plus|mini|go|x|hd版|版|客户端|手机版|安卓版|ios版|pc版|"
    r"app|application)$",
    re.IGNORECASE,
)
# 末尾括号及内容（中英文）：淘宝(官方) / 微信【官方】 → 淘宝 / 微信
_PAREN_SUFFIX_RE = re.compile(r"[\(（\[【\{][^\)\）\]】\}]*[\)\）\]】\}]\s*$")

# 分类推断关键词规则：(关键词列表, AppClass)。按顺序匹配，先命中先返回。
# 关键词来自火眼 func[22170] 分类思想 + 常见应用名实证。
_NAME_CLASS_RULES: List[tuple] = [
    # mail 放在 im 之前：避免 "qq" 先把 "QQ邮箱" 误判为 im。
    (["邮箱", "mail", "outlook", "gmail", "网易邮箱", "qq邮箱", "foxmail",
      "邮件"], 2),  # mail
    (["微信", "wechat", "weixin", "qq", "tim", "钉钉", "dingtalk", "飞书",
      "lark", "whatsapp", "telegram", "messenger", "line", "kakaotalk",
      "viber", "signal", "skype"], 1),  # im
    (["浏览器", "browser", "chrome", "edge", "firefox", "safari", "夸克",
      "uc浏览器", "opera", "360浏览器"], 3),  # browser
    (["地图", "map", "高德", "百度地图", "腾讯地图", "导航", "gps"], 4),  # geo
    (["淘宝", "京东", "拼多多", "天猫", "闲鱼", "苏宁", "国美", "购物",
      "amazon", "ebay", "shop", "商城", "唯品会", "得物", "1688", "当当"], 5),  # ecommerce
    (["网盘", "云盘", "cloud", "百度网盘", "阿里云盘", "腾讯微云", "onedrive",
      "dropbox", "icloud", "坚果云"], 6),  # clouddisk
    (["下载", "download", "迅雷", "idm", "fDM"], 8),  # download
    (["游戏", "game", "和平精英", "王者荣耀", "原神", "英雄联盟", "steam",
      "网易云游戏", "手游"], 9),  # game
    (["新闻", "news", "头条", "网易新闻", "腾讯新闻", "搜狐", "新浪新闻",
      "澎湃", "人民日报", "新华社", "cctv"], 10),  # news
    (["安全", "杀毒", "卫士", "safe", "360手机卫士", "腾讯手机管家", "猎豹清理",
      "安全中心"], 11),  # safe
    (["视频", "video", "抖音", "快手", "b站", "bilibili", "优酷", "爱奇艺",
      "腾讯视频", "芒果", "西瓜视频", "youtube", "tiktok", "直播", "斗鱼",
      "虎牙"], 12),  # video
]


def icon_for_class(app_class: int) -> tuple:
    """AppClass → (icon_name, icon_category)。未知/越界统一兜底。"""
    if app_class is None:
        return DEFAULT_ICON
    return APP_CLASS_ICONS.get(int(app_class), DEFAULT_ICON)


def norm_name(name: Optional[str]) -> str:
    """确定性名称标准化：用于反向索引的精确匹配键。

    处理：strip → 全角转半角 → 统一小写 → 去末尾括号内容 → 去末尾版本后缀。
    **不做**子串/包含/编辑距离匹配——那些会引入跨应用误配。
    空值返回 ""。
    """
    if not name:
        return ""
    s = str(name).strip()
    if not s:
        return ""
    # 全角转半角（NFKC 同时处理全角字母数字与兼容字符）
    s = unicodedata.normalize("NFKC", s)
    # 去所有空白字符（含全角空格）
    s = re.sub(r"\s+", "", s)
    if not s:
        return ""
    # 去末尾括号及内容（迭代处理嵌套/多重：淘宝(官方)HD → 先去括号再去后缀）
    prev = None
    while prev != s:
        prev = s
        s = _PAREN_SUFFIX_RE.sub("", s).strip()
        s = _VERSION_SUFFIX_RE.sub("", s).strip()
    return s.lower()


# 系统预装应用精确名集合（iOS/Android 自带应用）。
# 用精确匹配（norm 后相等）而非子串：避免把"360通讯录/墨迹天气/美颜相机/百度翻译"
# 等第三方应用误判为 system。这些应用火眼字典不收（无 BcpApp），但应正确分类
# 而非全落 other。长尾变体（如"设置存储"）归 other，零误伤优先。
_SYSTEM_APP_NAMES = frozenset([
    "设置", "相机", "信息", "时钟", "日历", "计算器", "指南针", "天气",
    "通讯录", "备忘录", "照片", "电话", "文件", "活动", "家庭", "快捷指令",
    "语音备忘录", "iTunes", "iTunes Store", "Watch", "股市", "测距仪",
    "提示", "播客", "提醒事项", "提醒", "健身", "翻译", "查找", "图书",
    "帮助", "反馈", "秒表", "定时器", "健康",
])
_SYSTEM_APP_NAMES_NORMED = frozenset(norm_name(x) for x in _SYSTEM_APP_NAMES)


def classify_by_name(name: Optional[str]) -> int:
    """按应用名关键词推断 AppClass。未命中返回 -1。

    注意：这里用子串包含是安全的，因为只决定大类（im/mail/...），不决定
    具体归并到哪个 BcpApp——后者由 norm_name 精确匹配 name_index 负责。
    """
    if not name:
        return DEFAULT_APP_CLASS
    s = str(name).lower()
    for keywords, cls in _NAME_CLASS_RULES:
        for kw in keywords:
            if kw.lower() in s:
                return cls
    # 系统预装应用：精确匹配（norm 后相等），零误伤。
    if name:
        if norm_name(name) in _SYSTEM_APP_NAMES_NORMED:
            return 13
    return DEFAULT_APP_CLASS


def build_name_index(bcpapp: dict) -> Dict[str, List[int]]:
    """从 bcpapp.json 构建应用名反向索引：norm_name → [BcpApp, ...]。

    用于跨厂家归并：厂家 A 的码 X、厂家 B 的码 Y，只要应用名都标准化到
    同一个键，就能归并到同一组 BcpApp。多命中（同名多 BcpApp）时保留全部，
    由调用方按频次/最小码消歧，不在这里武断取第一个。
    """
    index: Dict[str, List[int]] = {}
    if not isinstance(bcpapp, dict):
        return index
    for key, rec in bcpapp.items():
        # 跳过元数据键（_schema / _note）
        if isinstance(key, str) and key.startswith("_"):
            continue
        if not isinstance(rec, dict):
            continue
        bcp_app = rec.get("BcpApp")
        try:
            bcp_app_int = int(bcp_app) if bcp_app is not None else None
        except (TypeError, ValueError):
            bcp_app_int = None
        names = set()
        nm = rec.get("Name")
        if nm:
            names.add(str(nm))
        dn = rec.get("DispName")
        if dn:
            names.add(str(dn))
        for nm in names:
            k = norm_name(nm)
            if k:
                index.setdefault(k, [])
                if bcp_app_int is not None and bcp_app_int not in index[k]:
                    index[k].append(bcp_app_int)
    return index
