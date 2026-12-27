# 技术规约

本目录描述生产级 MVP 的目标设计。实际运行情况由[仓库首页](../../README.md)和实测记录说明。产品行为见[产品规约](../product/README.md)。

从[架构](architecture.md)、[数据约束](data-model.md)和[完整物理模型](schema/README.md)定位组件、归属、物理表与事务。[项目操作模型](operations.md)与[实体状态机](state-machines.md)规定 Plan、Build、Restore 及全部核心实体的合法转换。追踪一次构建时，按[智能体调度](agents.md)、[混合式意图识别](intent-recognition.md)、[Agent Runtime 契约](agent-runtime.md)、[系统提示词与 Skill](agent-prompts.md)、[会话上下文与状态反馈](conversation-and-feedback.md)、[模型上下文](models.md)、[网关与压缩算法](model-context.md)、[API 与事件契约](api-and-events.md)及[执行一致性](execution.md)核对授权、输入、工具与恢复。

[交付链路](delivery.md)定义候选源码和正式版本的关系，[应用运行](application-runtime.md)、[沙箱与模板契约](sandbox-and-template.md)与[泛域名预览网关](preview-gateway.md)定义模板、隔离、数据交接、预览与 Visual Edit 边界。[UI/UX 与双语体系](ui-and-i18n.md)定义前端视觉、全交互状态与国际化规范，[配置与部署拓扑](configuration-and-deployment.md)统一环境变量、密钥与单机编排。[运行保障](quality.md)与[验收测试追踪矩阵](verification-matrix.md)约定各阶段的证据与自主实施完成标准。

## 仍需实测或决策

| 问题 | 锁定方案前的证据 |
|---|---|
| 自托管 OpenSandbox 与宿主机隔离 | 在目标 Linux 主机验证强隔离、网络限制、资源上限、预览和销毁能够同时工作 |
| 生成应用的后端、登录和数据库 | 用完整示例验证权限隔离、数据在重启后存续、迁移兼容和独立导出 |
| DeepSeek 配置和运行限额 | 用真实多模态、工具调用、取消、用量、延迟与成本结果选择初始配置 |
| 容量与临时资源 | 以磁盘占用、实际负载和回收测试确定临时资源期限、配额与告警阈值 |

不得将某个供应商的默认配置或讨论中的示例数字当成验收保证。
