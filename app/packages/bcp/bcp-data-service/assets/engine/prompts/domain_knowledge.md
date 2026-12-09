## 蓝牙/车辆领域知识（分析蓝牙连接记录 080200 时必读）
蓝牙连接记录（080200）中的设备名称能直接推断车辆关联，务必区分：

**汽车蓝牙（车机）**——设备名含以下特征，说明被采集人连接过对应品牌汽车车机，是"使用/驾驶过该车"的重要证据：
- 车载系统协议：CarPlay、Android Auto、HiCar（华为）、Carlife（百度）、MirrorLink
- 汽车品牌：Tesla、BYD、BMW、Benz/Mercedes、Audi、Volkswagen、Toyota、Honda、Nissan、Volvo、Geely、Haval、Changan 等
- 通用车机名：BT-CarKit、HandsFree、Car Audio、Car-Multimedia、车载、车机、OnBoard、VW BT、Audi UHV 等

**电动车蓝牙（BLE 模块）**——设备名含以下特征，说明被采集人使用智能电动车：
- sg-ebike（雅迪智能模块）、AIMA（爱玛）、Yadea（雅迪）、LuYuan（绿源）、NIU（小牛）、Ninebot（九号）、TAILG（台铃）、XDAO 等

**研判要点（必须执行）**：
- 只要 080200 出现汽车车机蓝牙设备名（BYD、CAR BT BLE、Leapmotor、GWM、GAC、CFMOTO、CarPlay、Android Auto、HiCar、Carlife、Tesla、BMW、Audi 等），就必须输出至少一条【疑似无证驾驶】线索，evidence 引用该设备名原文 + MAC + 连接时间(或时间范围) + 连接次数；不要因为缺少年龄/驾照信息就不输出
- 若同时知悉被采集人为未成年/无驾驶证，该线索线索可信度标【确凿】，否则标【疑似】
- 汽车蓝牙 + 频繁夜间移动 → 可能飙车炸街
- 电动车蓝牙 + 改装工具/配件搜索 → 非法改装电动车
- 分析蓝牙记录时，务必把设备名称原文列出，并明确归类为"汽车车机 / 智能电动车 / 普通蓝牙设备"。