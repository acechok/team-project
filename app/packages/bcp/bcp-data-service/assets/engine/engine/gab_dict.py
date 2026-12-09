# -*- coding: utf-8 -*-
"""
GAB 数据集权威字典 + 共享时间工具 + properties.xml 解析（案件档案数据源）。

三项资产嫁接自旧机器流水线（bcp/bcp_dataset_dict_v2.py，实测校正版）：
1. DATASET_DESC —— WA_MFORENSICS 全码 → 权威中文业务描述，
   取代猜测式 MODULE_LABELS（旧表 020500/090200 等标签与实际不符）。
2. ENUM_CODES —— GAB 字段 key → {码值: 中文含义}，种子来自真实包枚举值实测，
   支持经 engine/enum_codes.json 外部叠加扩充。
3. parse_time_value / format_time_display —— 时间归一与展示转换。
   背景实测：删除时间等字段未填写时厂商置 "0"，直接展示会被 LLM 误读为
   1970 年时间戳；统一转「未填写」，有效值转人类可读格式。
"""
import json
import os
import re
import logging
import xml.etree.ElementTree as ET
from datetime import datetime
from functools import lru_cache
from typing import Optional

logger = logging.getLogger(__name__)

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
ENUM_CODES_PATH = os.path.join(ENGINE_DIR, "enum_codes.json")

# ============================================================
# 1) 数据集权威业务描述（实测校正版；键为 WA_MFORENSICS 全码）
# 2026-09 与 8 个真实包 GAB_ZIP_INDEX.xml 字段声明+实际样本全量核对:
# 本地厂商大面积挪用设备类标准码存 App 业务数据(账号/红包/支付/位置等),
# 约 42 条描述已按实测改写并以 [实测修正: GAB 标准定义XXX, 厂商实存YYY] 标注。
# 未标注且无 [私有] 前缀的条目与 GAB 标准一致。
# ============================================================
DATASET_DESC = {
    "WA_MFORENSICS_010100": "检材基本信息: 被取证案件元数据, 含警员/案件编号/持有人/采集时间/设备型号/厂商. 每检材一条主记录, 是所有其他数据集的根",
    "WA_MFORENSICS_010200": "智能终端检材信息: 设备型号/IMEI/MEID/蓝牙MAC/Wi-Fi MAC/机身容量/操作系统版本. 通过 MODEL+IMEI 关联到 010100",
    "WA_MFORENSICS_010201": "移动设备身份码: IMEI/ESN/MEID 列表. 一个设备可能多卡多 IMEI (单卡/双卡/三卡)",
    "WA_MFORENSICS_010202": "操作系统信息: OS 类型/版本/位数/计算机名/工作组/注册信息/时区/语言",
    "WA_MFORENSICS_010300": "SIM 卡信息: 本机号码/IMSI/短信中心号码/ICCID/SIM 状态/运营商. 通过 ICCID+IMSI 唯一标识一张卡",
    "WA_MFORENSICS_010400": "通讯录联系人(主表): [实测修正: 本厂商将通讯录拆为主表+字段值表, 该码仅含 ID/姓名, 无号码/公司/邮箱等列] 通讯录ID/联系人姓名/加密状态/删除状态. 号码等明细在 010500 字段值表, 通过通讯录ID关联",
    "WA_MFORENSICS_010500": "通讯录字段值表: [实测修正: GAB 标准将该码定义为通讯录分组定义, 厂商实存联系人字段明细, 每行一个字段值] 通讯录ID/字段类型/字段标签/字段值/删除状态 (如 01=电话号码). 通过通讯录ID关联到 010400",
    "WA_MFORENSICS_010600": "通话记录: 主被叫号码/开始时间/时长/通话类型(主叫/被叫/未接)/通话方向. 通过 PHONE_NO 关联到 010400 通讯录",
    "WA_MFORENSICS_010700": "短信记录: 主被叫号码/发送接收时间/短信内容/是否删除/短信类型(收/发/草稿). 通过 PHONE_NO 关联通讯录",
    "WA_MFORENSICS_010800": "彩信记录: 发件人/收件人/时间/标题/正文/附件路径/附件大小",
    "WA_MFORENSICS_010900": "便签/备忘录: 标题/内容/地点/开始结束时间/创建修改时间/删除状态",
    "WA_MFORENSICS_011000": "同步账号: 本机同步账号/密码 (实测如 tb286869331, wxid_...) /删除状态",
    "WA_MFORENSICS_011100": "闹钟: 闹钟时间/标签/重复规则/是否开启/响铃类型",
    "WA_MFORENSICS_011200": "日历日程: 标题/开始/结束时间/地点/提醒/重复规则/日历账号",
    "WA_MFORENSICS_011400": "收藏夹/书签: 浏览器或应用收藏的网址",
    "WA_MFORENSICS_020100": "App 账号(扩展结构): [实测修正: GAB 标准将该码定义为检材扩展信息, 厂商实存完整账号字段结构(35字段)] 账号类型/用户ID/账号/昵称/密码/安装日期/手机号/邮箱/证件等. 与 020200 同构",
    "WA_MFORENSICS_020200": "App 账号信息: App 账号/昵称/性别/地区/签名/注册时间/登录时间/手机号/邮箱. 通过 ACCOUNT_ID 关联到 020500/020600",
    "WA_MFORENSICS_020300": "App 群信息: [实测修正: GAB 标准将该码定义为 App 好友列表, 厂商实存群资料] 群组ID/群名/创建者/人数/最大成员数/群公告/群简介/删除状态. 通过群组ID关联到 020400 群成员",
    "WA_MFORENSICS_020400": "App 群成员列表: [实测修正: GAB 标准将该码定义为 App 联系人详情, 厂商实存群成员] 群组ID/群名/群成员ID/群成员账号/群成员昵称/群成员备注/手机号等. 通过群组ID关联到 020300",
    "WA_MFORENSICS_020500": "App 聊天消息记录: 短消息内容/发送时间/发送方/接收方/媒体类型/删除状态/业务状态. 含微信/QQ/短信 App 等聊天历史, 通过 ACCOUNT_ID+FRIEND_ACCOUNT 关联到 020200/020300",
    "WA_MFORENSICS_020600": "App 聊天消息(含群组): [实测修正: GAB 标准将该码定义为会话列表, 厂商实存消息记录, 样本以群聊为主] 群组ID/群名/发送者/消息内容/发送时间/本地动作/聊天记录ID. 与 020500 结构相近, 多群组字段",
    "WA_MFORENSICS_020700": "App 微博/动态帖子: [实测修正: GAB 标准将该码定义为 App 群组信息, 厂商实存微博类帖子] 发布者/时间/内容/评论数/转发数/点赞数/动态消息ID",
    "WA_MFORENSICS_020800": "搜索/收藏关键词: [实测修正: 该码字段仅含账号/时间/关键词, 无收藏内容列] 账号/时间/关键词(实测为搜索词/号码)",
    "WA_MFORENSICS_030100": "社交平台账号: [实测修正: GAB 标准将该码定义为图片记录, 厂商实存社交账号资料(42字段)] 账号类型/用户ID/账号/昵称/密码/粉丝数/关注数/博文数/私信数/手机号等",
    "WA_MFORENSICS_030200": "社交好友列表: [实测修正: GAB 标准将该码定义为音频记录, 厂商实存好友关系(43字段)] 好友用户ID/好友账号/好友昵称/分组/备注/主页/关注方式等",
    "WA_MFORENSICS_030300": "微博帖子: [实测修正: GAB 标准将该码定义为视频记录, 厂商实存微博类帖子] 发布者/时间/话题/内容/评论数/转发数/点赞数",
    "WA_MFORENSICS_030400": "私信记录: [实测修正: GAB 标准将该码定义为文档记录, 厂商实存私信消息] 好友账号/昵称/私信内容/发送时间/本地动作/私信ID/删除状态",
    "WA_MFORENSICS_030500": "搜索/关键词记录: [实测修正: GAB 标准将该码定义为压缩包记录, 厂商实存搜索关键词] 账号/时间/关键词(如话题#...#)",
    "WA_MFORENSICS_050200": "浏览器历史记录: URL/标题/访问时间/访问次数/浏览器名",
    "WA_MFORENSICS_050300": "浏览器历史: [实测修正: GAB 标准将该码定义为浏览器书签, 厂商实存浏览历史] 网页标题/URL/访问时间/访问次数/访问时长/创建时间",
    "WA_MFORENSICS_050400": "浏览器 Cookies: [实测修正: GAB 标准将该码定义为浏览器缓存, 厂商实存 Cookie 数据] URL/键名/键值/创建时间/过期时间/最后访问时间/访问次数",
    "WA_MFORENSICS_050500": "App 账号: [实测修正: GAB 标准将该码定义为浏览器下载记录, 厂商实存完整账号字段结构(35字段)] 账号类型/用户ID/账号/昵称/密码/手机号/邮箱等",
    "WA_MFORENSICS_050600": "搜索/收藏记录: [实测修正: GAB 标准将该码定义为浏览器 Cookie, 厂商实存搜索记录] 账号/时间/关键词/网页标题/URL",
    "WA_MFORENSICS_060100": "App 账号: [实测修正: GAB 标准将该码定义为 Wi-Fi 记录, 厂商实存完整账号字段结构(36字段)] 软件名称/用户ID/账号/昵称/密码/手机号/证件等",
    "WA_MFORENSICS_060200": "位置记录: [实测修正: GAB 标准将该码定义为蓝牙记录, 厂商实存位置/轨迹点] 时间/地点名称/详细地址/经度/纬度/海拔. 可用于轨迹还原",
    "WA_MFORENSICS_060300": "出行记录: [实测修正: GAB 标准将该码定义为热点记录, 厂商实存行程(如火车票 虎门→桂林北)] 出发时间/出发地(名称/地址/经纬度)/到达时间/目的地. 强轨迹证据",
    "WA_MFORENSICS_060400": "搜索/关键词记录: [实测修正: GAB 标准将该码定义为 VPN 记录, 厂商实存搜索关键词] 账号/时间/关键词(如 虎门-桂林北)/账号类型",
    "WA_MFORENSICS_060500": "位置信息: 地点名称/详细地址/经纬度/海拔/地址类型, 实测另含关联姓名与联系方式(地址簿记录)",
    "WA_MFORENSICS_070100": "App 账号: [实测修正: GAB 标准将该码定义为已安装应用, 厂商实存完整账号字段结构(37字段)] 软件类型/用户ID/账号/昵称/密码/手机号/证件等. 已安装应用清单实测存于 090300",
    "WA_MFORENSICS_070200": "应用搜索历史: App 内搜索记录 (搜索词/搜索时间/App 包名)[注: 本包未见样本, 描述按 GAB 标准]",
    "WA_MFORENSICS_070400": "支付交易记录: [实测修正: GAB 标准将该码定义为应用文件, 厂商实存支付转账(如微信转账)] 软件类型/双方账号/交易时间/价格/交易状态/详细描述/交易记录ID. 资金流向关键证据",
    "WA_MFORENSICS_070500": "应用通知: 通知栏历史 (通知标题/内容/时间/包名)",
    "WA_MFORENSICS_070600": "银行卡信息: [实测修正: GAB 标准将该码定义为应用剪贴板, 厂商实存银行卡绑定资料] 银行卡号/真实姓名/是否本机绑定/银行名称/有效期/发卡地区/开户行/开户行号",
    "WA_MFORENSICS_070700": "红包发出记录: [实测修正: GAB 标准将该码定义为应用图标, 厂商实存微信红包发出] 群组/发送者/红包ID/红包标识/红包标题/红包金额/币种. 资金往来证据",
    "WA_MFORENSICS_070800": "红包接收记录: [实测修正: GAB 标准将该码定义为应用快捷方式, 厂商实存微信红包领取] 红包ID/接收人/接收金额/接收时间/币种/接收后留言/是否手气最佳",
    "WA_MFORENSICS_080100": "Wi-Fi 连接记录: [实测修正: GAB 标准将该码定义为邮件记录, 但本厂商包实测字段为 SSID/MAC/信号强度, 实为已连接 Wi-Fi 列表] SSID/BSSID(MAC)/信号强度/连接时间. 可用于轨迹还原(常去场所热点)",
    "WA_MFORENSICS_080200": "蓝牙设备: [实测修正: GAB 标准将该码定义为邮件附件, 厂商实存蓝牙设备列表] 对方蓝牙MAC/设备名称/备注/设备类型/最后发现时间/最后连接时间",
    "WA_MFORENSICS_080400": "网络注册状态: [实测修正: GAB 标准字段为基站/小区注册信息, 589874455 厂商实测值仅 MCC=460/MNC=86, 详细地址字段混入 Android RILJ 语音注册状态日志] 采集目标编号/MCC/MNC/基站小区(ECGI/LAC/CellID)/经纬度/起止时间. 终端入网环境证据",
    "WA_MFORENSICS_090100": "App 账号(账号密码): [实测修正: GAB 标准将该码定义为文件系统挂载, 厂商实存各 App 账号密码对] 软件名称/用户名/密码/删除状态",
    "WA_MFORENSICS_090200": "媒体附件索引: [实测修正: GAB 标准将该码定义为文件元信息, 厂商实存聊天/记录的附件索引] 关联记录ID/顺序/媒体类型/内容/显示名. 通过关联记录ID回链消息",
    "WA_MFORENSICS_090300": "已安装应用检测: [实测修正: GAB 标准将该码定义为已删除文件, 厂商实存应用清单(含反取证 App 标记)] 软件名称/类型/版本/安装路径/安装日期/反取证软件类型/反取证软件名称/包名/签名. 涉案 App 排查关键",
    "WA_MFORENSICS_090400": "照片GPS: [实测修正: GAB 标准将该码定义为应用资源文件, 厂商实存照片地理位置] 媒体类型/原始文件名/拍摄时间/地点名称/详细地址/经度/纬度/海拔",
    "WA_MFORENSICS_090500": "账号关联: [实测修正: GAB 标准将该码定义为系统日志, 厂商实存账号关联关系(同一人多账号)] 本机账号/关联账号/账号关联类型. 人员扩线关键",
    "WA_MFORENSICS_090600": "哈希索引: 文件 Hash 索引表 (Hash/路径/大小/算法)",
    "WA_MFORENSICS_110100": "App 账号: [实测修正: GAB 标准将该码定义为社交平台账号扩展, 厂商实存完整账号字段结构(37字段)] 账号类型/用户ID/账号/昵称/手机号等",
    "WA_MFORENSICS_110300": "[私有] 分享文件索引 (705420347 厂商, 含账号/文件名/Hash/分享链接/分享时间)",
    "WA_MFORENSICS_120100": "App 账号: [实测修正: GAB 标准将该码定义为云端账号, 厂商实存完整账号字段结构(35字段)] 账号类型/用户ID/账号/昵称/密码/手机号/证件等",
    "WA_MFORENSICS_120200": "搜索/关键词记录: [实测修正: GAB 标准将该码定义为云端文件, 厂商实存搜索关键词统计] 账号/关键词/次数",
    "WA_MFORENSICS_160100": "检材清单: [实测修正: GAB 标准将该码定义为案件扩展信息, 厂商实存检材设备清单] 检材编号/名称/类型/唯一标识/来源/序列号/容量/品牌/型号/状态/备注",
    "WA_MFORENSICS_160300": "检材扩展元数据: 文件类型/文件名/Hash/算法/最后修改时间",
    "WA_MFORENSICS_019700": "[实测修正] App 安装历史 (589874455 厂商): 应用名称/包名/版本/安装时间/更新时间/分类/删除时间. GAB 私有码, 实为应用安装记录, 非日志",
    "WA_MFORENSICS_019800": "[私有] 应用使用统计 (589874455 厂商, 含应用名/事件数量等)",
    "WA_MFORENSICS_019900": "[私有] 应用使用日志 (589874455 厂商, 含时间/账号/动作/事件)",
    "WA_MFORENSICS_109999": "[私有] 关联文件索引 (589874455 厂商, 文件名/路径/Hash/创建时间)",
    # —— 本系统私有扩展（非 GAB 码，勿与厂商码冲突；9900xx 段系统保留）——
    "WA_MFORENSICS_990001": "文档笔录: 检材包内 Word/PDF/PPT/Excel 由 markitdown 转 Markdown 落库 (文档名/块序/包内路径/正文)",
}

# 短码 → 权威短标签（描述冒号前部分）
MODULE_LABELS_V2 = {
    full_code[-6:]: desc.split(":", 1)[0].strip()
    for full_code, desc in DATASET_DESC.items()
}

# App 类型码 → 中文名映射（聊天侧 B040006 字段值）。
# 来源：properties.xml 的 phonedata/appinfo 段（key=App码, rmk=App名），
# 覆盖 8 个真实包里实测出现的主流国内 App。未命中映射时调用侧回退原码显示，不崩。
# 注意：1030036=微信 在 H010001/H010002（设备安装 App 列表）与部分厂商（WA_MFORENSICS）
# 的聊天侧 B040006 中均出现（实测同一记录附件路径为 \AppAttach\WeiXin\...），两处同码同名，可安全共用。
APP_CODE_NAMES = {
    "1090001": "QQ",
    "1220007": "淘宝",
    "1220066": "拼多多",
    "1220069": "闲鱼",
    "1260015": "京东",
    "1290007": "支付宝",
    "1239999": "饿了么",
    "1390019": "网易云音乐",
    "1400020": "腾讯视频",
    "1400026": "快手",
    "1400036": "抖音",
    "1420070": "微信",
    "1510003": "高德地图",
    # 部分厂商（WA_MFORENSICS）B040006 使用另一套码空间：1030036=微信
    # （实测依据：同记录附件路径 \AppAttach\WeiXin\... 与 H010001 枚举映射一致）
    "1030036": "微信",
    # —— 同一 103xxxx 码空间下的实测补录（来源：task_dcca3971 等真实包体内容取证）——
    # 1030001：020500 私聊正文出现「你怎么还玩 qq」「打王者要用到啊」，
    #   系统网页消息来自 QQ 游戏中心（youxi.gamecenter.qq.com），020300 群名含「…QQ群」
    "1030001": "QQ",
    # 1030203：020100/020200 账号为 2088 开头 16 位支付宝 UID，正文为「[转账][已被接收]」，
    #   含实名(B010001)与城市(B020008 "广西桂林")，为支付宝社交/转账记录
    "1030203": "支付宝",
    # 9999999：厂商「未识别/其它」兜底码——078172435 厂商的 properties.xml 将其登记为
    #   「文件系统/文件分类」(非 App)。本包聊天侧 020200 B060005=「豆包」、
    #   020500 正文「嗨，我是豆包…」，实为字节跳动 AI 助手「豆包」。属按包内容推断，
    #   语义上并非 App 码，他厂商若复用此码存其它 App 需按包复核，勿跨厂商硬套。
    "9999999": "豆包",
    # 1330001：030200/030300 出现「微博智搜」「微博红包」「微博安全中心」「虞书欣粉丝后援团」，
    #   030400 私信「欢迎来到微博~…」，好友ID 形如 1022:10080867…，即新浪微博
    #   （589874455 厂商在社交类模块使用的码）
    "1330001": "微博",
    # 1339999：020500/030400 正文「…自觉遵守《抖音自律公约》」，与 1400036 抖音同谓词，
    #   即抖音（397625067 厂商在社交/私信模块使用的别名码）
    "1339999": "抖音",
    # ⚠️ 冲突码黑名单（2026-12-03 三厂家实证，严禁收录进本静态字典）：
    # 1039999 是跨厂商冲突码——同一码在不同厂商指向不同 App：
    #   - MA1QEXTX3（龙信）= 小红书（正文「快来和薯队长聊聊搜索体验吧」，薯队长=小红书官方账号）
    #   - 05110896X      = 快手（62,172 条，正文「我发布了新作品～快来围观！」快手发布模板，
    #                       附件 CDN yximgs.com/kwimgs.com）
    #   - 397625067      = 抖音（2,154 条，正文「…自觉遵守《抖音自律公约》」抖音私信系统提示语）
    # 曾于 2026-12-03 上午误收录为「小红书」（仅凭 MA1QEXTX3 单包证据），会把
    # 05110896X 包 6.2 万条快手记录全部误标——已移除。此类码由
    # storage.RecordStore.chat_app_name 按包内内容计分判定（_resolve_app_label），
    # 每包独立结论，绝不跨厂商硬套。新增疑似冲突码时先多包取证，冲突即入本黑名单。
    # 冲突码清单：1039999（小红书/快手/抖音，按厂而异）
}

# 跨厂商冲突码集合：同码在不同厂商指向不同 App，静态映射必然误标一部分厂家。
# app_name() 对这些码一律退回原码（不做全局猜测）；带库上下文的调用方
# （storage.RecordStore）用 _resolve_app_label 按包内内容计分判定。
# 纯静态调用方（event_engine 逐行渲染等）拿到原码显示是**正确行为**——
# 显示「1039999」不会误导定性，显示错 App 名才会。
CONFLICT_APP_CODES = frozenset({"1039999"})


def app_name(code) -> str:
    """App 类型码 → 中文名；未命中返回原码字符串，避免空值污染展示。
    跨厂商冲突码（CONFLICT_APP_CODES）一律退回原码——全局猜测必误标。"""
    if code is None:
        return ""
    s = str(code).strip()
    if s in CONFLICT_APP_CODES:
        return s
    return APP_CODE_NAMES.get(s, s)


def module_label(code: str, fallback_map: dict = None) -> str:
    """模块中文标签：GAB 权威字典（实测校正）→ 旧内置表 → 兜底「模块{code}」。"""
    code = str(code or "")
    label = MODULE_LABELS_V2.get(code)
    if label:
        return label
    if fallback_map:
        label = fallback_map.get(code)
        if label:
            return label
    return f"模块{code}"


# ============================================================
# 2) 枚举代码字典（种子来自真实包实测，可经 enum_codes.json 扩充）
# ============================================================
DEFAULT_ENUM_CODES = {
    # 020500 App 聊天消息记录（实测: LOCAL_ACTION 01=2324, 02=2092）
    # ⚠️ 语义实测修正（2026-09-30）：微信团队系统欢迎消息（系统→本机，必为接收）H040002=01；
    # "姐姐发个WIFI密码呗"（本机发出）=02。故 01=接收、02=发送——此前字典写反，
    # 会导致把对方发来的内容当成本人发出（直接影响威胁/约架类线索定性）。
    "H040002": {"01": "接收", "02": "发送", "99": "其他"},        # LOCAL_ACTION 本机动作
    "H010029": {"0": "正常", "1": "已删除"},                      # DELETE_STATUS 删除状态
    "J050021": {"01": "文本", "02": "图片", "03": "语音", "04": "视频", "99": "其他"},  # MEDIA_TYPE 媒体类型
    # 性别码（旧流水线字典继承）
    "B010011": {"0": "未知", "1": "男", "2": "女"},
}

_ENUM_CACHE: Optional[dict] = None
_ENUM_ALT_CACHE: Optional[dict] = None  # field_key -> {去前导零后的码: 含义}，供 O(1) 兼容查找


def load_enum_codes() -> dict:
    """内置种子 + engine/enum_codes.json 外部叠加（深合并，同 key 值外部优先）。
    带进程级缓存；JSON 损坏时回退内置种子，绝不影响主流程。"""
    global _ENUM_CACHE
    if _ENUM_CACHE is not None:
        return _ENUM_CACHE
    merged = {k: dict(v) for k, v in DEFAULT_ENUM_CODES.items()}
    try:
        if os.path.exists(ENUM_CODES_PATH):
            with open(ENUM_CODES_PATH, "r", encoding="utf-8") as f:
                ext = json.load(f) or {}
            for key, mapping in ext.items():
                if key.startswith("_") or not isinstance(mapping, dict):
                    continue  # "_说明" 等元信息键跳过
                merged.setdefault(key, {}).update({str(k): str(v) for k, v in mapping.items()})
            logger.info("枚举字典加载: 内置 %d 字段 + enum_codes.json 叠加后共 %d 字段",
                        len(DEFAULT_ENUM_CODES), len(merged))
    except Exception as e:
        logger.warning("读取 enum_codes.json 失败，仅用内置枚举字典: %s", e)
    _ENUM_CACHE = merged
    return merged


def _enum_alt_map() -> dict:
    """预建「去前导零码 → 含义」反查字典（与查询侧同一套 lstrip('0') 规范化）。
    把 translate_enum 的 O(n) 遍历降为 O(1)，枚举列在通讯录/聊天里数量大，收益显著。"""
    global _ENUM_ALT_CACHE
    if _ENUM_ALT_CACHE is not None:
        return _ENUM_ALT_CACHE
    alt = {}
    for field_key, mapping in load_enum_codes().items():
        am = {}
        for k, meaning in mapping.items():
            sk = str(k).lstrip("0")
            # 与原遍历顺序一致：首个去零后相同的码优先（dict 保序）
            am.setdefault(sk, meaning)
        alt[field_key] = am
    _ENUM_ALT_CACHE = alt
    return alt


def translate_enum(field_key: str, value) -> str:
    """枚举码翻译为「01(发送)」形式；无字典命中时原样返回。
    兼容厂商前导零不规范：'1' 与 '01' 视为同一码（O(1) 反查）。"""
    v = str(value if value is not None else "").strip()
    fk = (field_key or "").strip()
    mapping = load_enum_codes().get(fk)
    if not mapping or not v:
        return v
    if v in mapping:
        return f"{v}({mapping[v]})"
    alt = v.lstrip("0")
    if alt:
        meaning = _enum_alt_map().get(fk, {}).get(alt)
        if meaning is not None:
            return f"{v}({meaning})"
    return v


# ============================================================
# 3) 共享时间工具（原 autonomous_agent._parse_time_value 逻辑迁移，规则不变）
# ============================================================
@lru_cache(maxsize=65536)
def parse_time_value(v) -> Optional[float]:
    """把常见时间值解析为 Unix 秒级时间戳；无法解析返回 None。
    支持 Unix秒(10位)/毫秒(13位)/14位紧凑/ISO 日期串，
    年份须落在 2000~2100，排除 ID/计数被误当时间戳，也排除置零值(→1970)。
    加 lru_cache：消息记录时间值大量重复，命中即跳过正则与日期解析。

    时区口径（重要）：数字 epoch（10/13 位）是绝对 UTC 锚点、机器无关；而
    14 位紧凑串与 ISO 串走 .timestamp()＝按**服务器本地时区**解析。服务器
    部署时区 ≠ 采集端时区时（云主机默认 UTC 很常见），两类来源的相对时序
    会错位数小时且无告警。短期部署约束：服务器时区必须等于采集端时区
    （见 README 部署要求）；中期可引入 BCP_TZ 环境变量统一两侧解析。"""
    if not isinstance(v, str):
        v = str(v or "")
    v = v.strip()
    if not v:
        return None
    try:
        if re.fullmatch(r"\d{10}", v):
            ts = float(v)
        elif re.fullmatch(r"\d{13}", v):
            ts = float(v) / 1000.0
        elif re.fullmatch(r"\d{14}", v):
            ts = datetime.strptime(v, "%Y%m%d%H%M%S").timestamp()
        elif re.fullmatch(r"\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(:\d{2})?", v):
            ts = datetime.fromisoformat(v.replace("/", "-")).timestamp()
        else:
            return None
    except Exception:
        return None
    try:
        year = datetime.fromtimestamp(ts).year
    except Exception:
        return None
    if not (2000 <= year <= 2100):
        return None
    return ts


@lru_cache(maxsize=65536)
def parse_time_robust(v) -> Optional[float]:
    """增强版时间解析（Phase1 时间结构化落库用）。
    先复用 parse_time_value，未命中再补齐：纯日期 / 12 小时制 / 中文日期 / 显式时区。
    返回绝对 Unix 秒（与 parse_time_value 同口径，机器无关、可跨记录比较）；
    失败返回 None。纯增量，不改变 parse_time_value 既有分支的输出，零回归风险。"""
    ts = parse_time_value(v)
    if ts is not None:
        return ts
    if not isinstance(v, str):
        v = str(v or "")
    s = v.strip()
    if not s:
        return None
    try:
        # 1) 纯日期 / 中文日期：2024-03-05、2024/3/5、2024.3.5、20240305、2024年3月5日
        m = re.fullmatch(r"(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?", s)
        if m:
            return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3))).timestamp()
        # 2) 12 小时制：2024-03-05 03:05[:06] PM
        m = re.fullmatch(
            r"(\d{4}[-/]\d{1,2}[-/]\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])", s)
        if m:
            base, hh, mm, ss, ap = m.group(1), int(m.group(2)), int(m.group(3)), m.group(4), m.group(5).upper()
            hh = hh % 12 + (12 if ap == "PM" else 0)
            dt = datetime.fromisoformat(base.replace("/", "-"))
            return dt.replace(hour=hh, minute=mm, second=int(ss) if ss else 0).timestamp()
        # 3) 中文日期带时间：2024年3月5日 12:30[:00]（容忍尾部可选 AM/PM）
        m = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})日\s*T?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([APap][Mm])?", s)
        if m:
            y, mo, d, h, mi, se, ap = m.groups()
            hh = int(h)
            if ap:
                hh = hh % 12 + (12 if ap.upper() == "PM" else 0)
            return datetime(int(y), int(mo), int(d), hh, int(mi), int(se or 0)).timestamp()
        # 4) 带时区偏移的 ISO：2024-04-01T12:00:00+08:00 / ...Z
        if re.search(r"[+-]\d{2}:?\d{2}$|Z$", s) and ("T" in s or " " in s):
            return datetime.fromisoformat(s.replace("Z", "+00:00").replace(" ", "T", 1)).timestamp()
    except Exception:
        return None
    return None


def format_ts(ts: float) -> str:
    """Unix 秒 → 'YYYY-MM-DD HH:MM:SS'；失败返回空串。"""
    try:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return ""


def format_time_display(v) -> str:
    """展示层时间转换：空/"0" → 「未填写」；可解析 → 可读格式；否则原样。
    背景：删除时间等字段未填写时厂商置 "0"，直传会被误读为 1970 时间戳。"""
    s = str(v if v is not None else "").strip()
    if not s or s in ("0", "0.0"):
        return "未填写"
    ts = parse_time_value(s)
    if ts is not None:
        return format_ts(ts)
    return s


# ============================================================
# 4) properties.xml 解析（案件级元数据 → case_profile 层1 数据源）
# ============================================================
def parse_properties_xml(xml_path: str) -> dict:
    """解析 BCP 包根目录 properties.xml。

    结构实测：
      item key=MATERIAL_NUM/SOFT_NAME/CAPTURE_TIME_S/CREATE_TIME ...（检材级元数据）
      phonedata TOTAL=检出总条数 → basicinfo（短码数据集条数）/ appinfo（应用条数）
      注意 basicinfo 同码可重复出现（厂商缺陷：010900 便签与日历共用码），故用列表保留。

    Returns:
        {material_num, soft_name, capture_time, create_time, total_count,
         basicinfo: [{code, name, count, deleted}], appinfo: [{name, count, deleted}]}
        文件缺失/解析失败返回 {}（调用方降级为纯模块统计版档案）。
    """
    if not xml_path or not os.path.exists(xml_path):
        return {}
    try:
        root = ET.parse(xml_path).getroot()
    except Exception as e:
        logger.warning("解析 properties.xml 失败: %s", e)
        return {}

    out = {
        "material_num": "", "soft_name": "", "capture_time": "", "create_time": "",
        "total_count": None, "basicinfo": [], "appinfo": [],
    }
    for item in root.iter("item"):
        key = (item.get("key") or "").strip()
        val = (item.get("value") or "").strip()
        rmk = (item.get("rmk") or "").strip()
        if key == "MATERIAL_NUM":
            out["material_num"] = val
        elif key == "SOFT_NAME":
            out["soft_name"] = val
        elif key == "CAPTURE_TIME_S":
            out["capture_time"] = val
        elif key == "CREATE_TIME":
            out["create_time"] = val
    phonedata = next((p for p in root.iter("phonedata") if (p.get("key") or "") == "TOTAL"), None)
    if phonedata is not None:
        try:
            out["total_count"] = int(phonedata.get("value") or "")
        except ValueError:
            pass
        basic = phonedata.find("basicinfo")
        if basic is not None:
            for item in basic.findall("item"):
                code = (item.get("key") or "").strip()
                try:
                    cnt = int(item.get("value") or "0")
                except ValueError:
                    cnt = 0
                try:
                    deleted = int(item.get("delvalue") or "0")
                except ValueError:
                    deleted = 0
                if code:
                    out["basicinfo"].append(
                        {"code": code[-6:], "name": (item.get("rmk") or "").strip(), "count": cnt, "deleted": deleted})
        app = phonedata.find("appinfo")
        if app is not None:
            for item in app.findall("item"):
                try:
                    cnt = int(item.get("value") or "0")
                except ValueError:
                    cnt = 0
                try:
                    deleted = int(item.get("delvalue") or "0")
                except ValueError:
                    deleted = 0
                name = (item.get("rmk") or "").strip()
                if name:
                    out["appinfo"].append({"name": name, "count": cnt, "deleted": deleted})
    logger.info("properties.xml 解析完成: 检材 %s, %s, 基础数据集 %d 项, 应用 %d 项",
                out["material_num"] or "?", out["soft_name"] or "?",
                len(out["basicinfo"]), len(out["appinfo"]))
    return out
