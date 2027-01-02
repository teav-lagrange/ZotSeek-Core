# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## Context menu items

zotseek-menu-findRelated = 查找相关文献

## Toolbar

zotseek-toolbar-openZotSeek = 打开 ZotSeek
zotseek-toolbar-findSimilar = 查找相似文献

## Index status column

zotseek-column-notIndexed = 尚未按当前设置为此条目建立索引。
zotseek-column-firstFailed = 首次建立索引失败。没有可检索的段落。请重新建立索引。
zotseek-column-firstIncomplete = 首次建立索引未完成。部分段落可检索。请重新建立索引以补全缺失的文本。
zotseek-column-indexed = 已为所有选定来源建立索引。
zotseek-column-limited = 已达到段落上限。请提高上限并修复索引以纳入更多文本。
zotseek-column-empty = 索引已完成。所有选定来源均无可用文本。
zotseek-column-updateNeeded = 需要更新索引。没有可检索的段落。
zotseek-column-updateNeededSearchable = 需要更新索引。部分段落可检索。
zotseek-column-updateFailed = 索引更新或修复未完成。没有可检索的段落。请检查来源后重试。
zotseek-column-updateFailedSearchable = 索引更新或修复未完成。部分段落可检索。请检查来源后重试。
zotseek-column-excluded = 排除标签已暂停此条目的索引。移除标签即可恢复。
zotseek-column-unknown = 尚未核实索引状态。请更新索引以核实。
zotseek-column-loading = 正在检查索引状态…
zotseek-column-previous = 此结果基于之前的设置。未发现新增来源。下次索引时将验证新设置。

## Preference pane

zotseek-pref-title = ZotSeek
zotseek-pref-indexStatistics = 本地索引存储 · 所有模型
zotseek-counts-title = 更新范围内的条目
zotseek-counts-user = { zotseek-pref-indexScopeUser.label }
zotseek-counts-all = { zotseek-pref-indexScopeAll.label }
zotseek-counts-selection = 本次操作涉及的条目
zotseek-counts-summary = 摘要
zotseek-counts-full = 全文
zotseek-counts-withNotes = 包含子笔记
zotseek-counts-withoutNotes = 不含子笔记
zotseek-counts-withBooks = 包含图书
zotseek-counts-withoutBooks = 不含图书
zotseek-counts-total = 条目总数
zotseek-counts-searchable = 可检索
zotseek-counts-covered = 已覆盖
zotseek-counts-pending = 存在问题的条目
zotseek-counts-help = 有待解决问题的条目仍可检索。已覆盖的条目包括经核实为空的条目和因设置而截断的文本。
zotseek-counts-totals = 总计 { $total } · 可检索 { $searchable } · 已覆盖 { $covered } · 存在问题的条目 { $pending }
zotseek-counts-ready = 已有可用于语义检索的段落。
zotseek-counts-notReady = 已统计的条目中没有可检索的段落。
zotseek-counts-empty = 此范围内没有条目。
zotseek-counts-unresolved = 暂时无法核实任何条目。
zotseek-counts-unavailable = 无法获取条目统计数据。
zotseek-pref-incompleteScope = 计数不完整。部分文库或文献暂时不可用。请刷新后重试。
zotseek-pref-papersIndexed = 含段落的条目
zotseek-pref-totalChunks = 总分块数
zotseek-pref-storageUsed = 存储占用
zotseek-pref-storageHelp = 段落统计涵盖所有模型和可访问文献库中已启用的来源，即使向量无法读取也会计入。存储占用为整个数据库文件的大小。
zotseek-pref-model = 模型：
zotseek-pref-avg = 平均：
zotseek-pref-chunksPerPaper = 分块/文献
zotseek-pref-lastIndexed = 上次索引：
zotseek-pref-refreshStats =
    .label = 刷新统计
zotseek-pref-compactDatabase =
    .label = 压缩数据库
zotseek-pref-reclaimMiB =
    .label = 压缩数据库（可回收 { $size } MiB）
zotseek-pref-reclaimGiB =
    .label = 压缩数据库（可回收 { $size } GiB）
zotseek-indexing-skippedRemoved = 已跳过 { $count } 个已移除的条目
zotseek-pref-autoCompact =
    .label = Zotero 空闲时自动压缩
zotseek-pref-autoCompactDesc = 仅在有足够可回收空间且没有索引任务进行时运行。
zotseek-pref-indexingMode = 索引模式
zotseek-pref-abstractOnly = 仅摘要
zotseek-pref-abstractOnlyMenu =
    .label = 仅摘要（更快）
zotseek-pref-abstractSpeed = 快速 • 每篇文献约1个分块
zotseek-pref-abstractDesc = 索引标题和摘要。适合按主题查找文献。
zotseek-pref-fullPaper = 全文
zotseek-pref-fullPaperMenu =
    .label = 全文（更彻底）
zotseek-pref-fullSpeed = 彻底 • 每页1-2个分块
zotseek-pref-fullDesc = 索引标题、摘要、所有 HTML 快照和全部 PDF，包括补充材料。
zotseek-pref-indexNotes =
    .label = 同时索引子笔记
zotseek-pref-indexNotesDesc = 每个子笔记都是独立的来源。关闭后立即隐藏笔记段落。运行更新以确认删除。
zotseek-pref-mcpServer = AI 智能体访问
zotseek-pref-mcpServerLabel =
    .label = 允许 AI 智能体搜索您的文献库（本地 MCP 服务器）
zotseek-pref-mcpServerDesc = 本机应用可以读取搜索结果，包括完整段落。连接的客户端可能会将结果发送到外部服务。
zotseek-pref-mcpServerUrl = 连接方式：
zotseek-pref-mcpServerWarning = Zotero 的 HTTP 端口不可用。若 HTTP 服务器已禁用，请在“设置 → 高级”中启用服务器并重启。无需开启文献库 API。
zotseek-pref-autoIndexing = 自动索引
zotseek-pref-autoIndexLabel =
    .label = 自动索引新条目
zotseek-pref-autoIndexDesc = 在后台索引新条目及相关更改，包括没有 PDF 的条目。
zotseek-pref-delayLabel = 索引前延迟：
zotseek-pref-seconds = 秒
zotseek-pref-delayDesc = 添加最后一个条目后等待这么长时间再开始自动索引。
zotseek-pref-noteDelayLabel = 重新索引已编辑笔记前的延迟：
zotseek-pref-noteDelayDesc = 笔记最后一次修改后等待这么长时间，再重新索引其所属条目。
zotseek-pref-indexScope = 索引范围
zotseek-pref-indexScopeUser =
 .label = 我的文献库
zotseek-pref-indexScopeAll =
 .label = 所有文献库
zotseek-pref-indexScopeDesc = 选择更新索引或自动索引时包含哪些文献库。
zotseek-pref-searchSettings = 搜索设置
zotseek-pref-resultsToShow = 显示结果数
zotseek-pref-resultsToShowDesc = 显示多少个匹配结果（5-100）
zotseek-pref-minSimilarity = 最低相似度
zotseek-pref-minSimilarityDesc = % — 过滤语义相似度过低的匹配（0-100）。仅作用于语义匹配；关键词匹配永远不会被它过滤。
zotseek-pref-advancedSettings = 高级设置
zotseek-pref-maxTokens = 每分块最大令牌数
zotseek-pref-maxTokensDesc = 分块大小上限（200-8000）
zotseek-pref-maxChunks = 每篇文献最大分块数
zotseek-pref-maxChunksDesc = 长文档限制（1-200）
zotseek-pref-excludeBooks =
    .label = 在索引和搜索中排除书籍
zotseek-pref-excludeBooksDesc = 已建立索引的书籍也会隐藏。关闭此选项可重新在搜索结果中显示这些书籍。
zotseek-pref-excludeTag = 排除标签
zotseek-pref-excludeTagDesc = 索引时跳过带有此标签的条目。已保存的段落仍可搜索。留空以禁用。
zotseek-pref-actions = 操作
zotseek-pref-updateIndex =
    .label = 更新索引
zotseek-pref-recommended = ✓ 推荐
zotseek-pref-updateIndexDesc = 重新检查每个条目的所选来源，包括之前不可用的文件。
zotseek-pref-rebuildIndex =
    .label = 重建索引
zotseek-pref-rebuildIndexDesc = 清除所有模型和文献库的索引，然后使用当前模型为所选范围内符合条件的条目建立索引。
zotseek-pref-clearIndex =
    .label = 清除索引
zotseek-pref-destructive = ⚠ 有破坏性
zotseek-pref-clearIndexDesc = 从数据库中删除所有嵌入向量。之后需要重新索引。
zotseek-pref-about = 关于
zotseek-pref-githubRepo =
    .value = GitHub 仓库
zotseek-pref-modelLine = 当前模型 · { $model }
zotseek-pref-avgLine = 平均：{ $avg } 分块/文献
zotseek-pref-lastIndexedLine = 上次索引：{ $date }
zotseek-pref-compacted = 数据库已压缩
zotseek-pref-compactionFailed = 压缩失败
zotseek-pref-healthHeader = 数据库健康

## Search dialog

zotseek-search-search =
    .value = 搜索：
zotseek-search-placeholder =
    .placeholder = 输入搜索查询（输入时自动搜索）...
zotseek-search-historyClear = 清除搜索历史
zotseek-search-historyCleared = 搜索历史已清除
zotseek-search-addQuery =
    .label = +
    .tooltiptext = 添加查询以进行AND/OR组合
zotseek-search-searchBtn =
    .label = 搜索
zotseek-search-and =
    .label = AND
zotseek-search-or =
    .label = OR
zotseek-search-using =
    .value = 使用
zotseek-search-minimum =
    .label = 最小值
zotseek-search-product =
    .label = 乘积
zotseek-search-average =
    .label = 平均值
zotseek-search-andDesc =
    .value = — 结果必须匹配两个查询
zotseek-search-query2 =
    .value = 查询 2：
zotseek-search-query3 =
    .value = 查询 3：
zotseek-search-query4 =
    .value = 查询 4：
zotseek-search-enterQuery = 输入查询 { $n }...
zotseek-search-removeQuery =
    .label = ✕
    .tooltiptext = 删除此查询
zotseek-search-mode =
    .value = 模式：
zotseek-search-modeHybrid =
    .label = 🔗 混合（推荐）
zotseek-search-modeSemantic =
    .label = 🧠 仅语义
zotseek-search-modeKeyword =
    .label = 🔤 仅关键词
zotseek-search-modeDesc =
    .value = 匹配类型：🔗 两种搜索 · 🧠 AI匹配 · 🔤 关键词匹配
zotseek-search-results =
    .value = 结果：
zotseek-search-bySection = 按章节
zotseek-search-byLocation = 按位置（逐段显示）
zotseek-search-settings =
    .label = ⚙ 设置
    .tooltiptext = 打开 ZotSeek 设置
zotseek-search-openSelected =
    .label = 打开选中项
zotseek-search-close =
    .label = 关闭
zotseek-search-initializing = 正在初始化搜索...
zotseek-search-hybrid = 混合
zotseek-search-semantic = 语义
zotseek-search-keyword = 关键词
zotseek-search-loadingModel = 正在加载AI模型（首次可能需要稍等）...
zotseek-search-finding = { $mode }搜索：正在查找...
zotseek-search-findingMulti = { $mode }搜索（{ $op }）：正在查找...
zotseek-search-noItemsFound = 未找到条目
zotseek-search-showInLibrary = 在文献库中显示
zotseek-search-showItemsInLibrary = 在文献库中显示 { $count } 个条目
zotseek-search-addToCollection = 添加到合集
zotseek-search-noCollections = 无合集
zotseek-search-moreCollections = ... 及其他 { $count } 个
zotseek-search-foundItems = 找到 { $count } 个条目
zotseek-search-foundItemsFromMatches = 找到 { $count } 个条目（来自 { $matches } 个匹配）
zotseek-search-foundItemsQuery = 找到 { $count } 个条目（{ $query }）
zotseek-search-searching = 搜索中...
zotseek-search-searchLabel = 搜索
zotseek-search-searchingMoment = 即将搜索...
zotseek-search-retrying = 索引已更改，正在重新搜索…
zotseek-search-indexBusy = 索引仍在更新中，请稍后重试。
zotseek-search-failed = 搜索失败：{ $error }
zotseek-search-noItemsMatchingAll = 未找到匹配所有查询的条目
zotseek-search-matchBoth = — 结果必须匹配两个查询
zotseek-search-matchAll = — 结果必须匹配所有查询
zotseek-search-matchAny = — 结果可匹配任一查询

## Results table columns

zotseek-column-match = 匹配
zotseek-column-title = 标题
zotseek-column-authors = 作者
zotseek-column-year = 年份
zotseek-column-location = 位置
zotseek-column-section = 章节

## Source labels

zotseek-source-abstract = 摘要
zotseek-source-fulltext = 全文
zotseek-source-title = 标题
zotseek-source-methods = 方法
zotseek-source-results = 结果
zotseek-source-content = 内容
zotseek-source-note = 笔记
zotseek-source-annotation = 注释
zotseek-search-hybrid-menuitem =
    .label = 🔗 混合（推荐）
zotseek-search-semantic-menuitem =
    .label = 🧠 仅语义
zotseek-search-keyword-menuitem =
    .label = 🔤 仅关键词

## Similar documents dialog

zotseek-similar-title =
    .title = 查找相似文献
zotseek-similar-similarTo = 相似于：{ " " }
zotseek-similar-loading = 加载中...
zotseek-similar-openSelected =
    .label = 打开选中项
zotseek-similar-close =
    .label = 关闭
zotseek-similar-initFailed = 初始化失败：{ $error }
zotseek-similar-noSource = 未选择源文献
zotseek-similar-finding = 正在查找相似文献...
zotseek-similar-loadingModel = 正在加载AI模型...
zotseek-similar-searching = 搜索中...
zotseek-similar-noResults = 未找到相似文献
zotseek-similar-found = 找到 { $count } 篇相似文献
zotseek-similar-searchFailed = 搜索失败：{ $error }

## Indexing progress

zotseek-indexing-title = ZotSeek 索引
zotseek-indexing-clearTitle = 正在清除 ZotSeek 索引
zotseek-indexing-clearConfirmTitle = 清除 ZotSeek 索引
zotseek-indexing-clearConfirmMsg = 这将删除所有存储的嵌入向量。您需要重新索引文献库。

    继续？
zotseek-indexing-initStorage = 正在初始化存储...
zotseek-indexing-deletingAll = 正在删除所有嵌入向量...
zotseek-indexing-clearedSuccess = 索引已成功清除！
zotseek-indexing-clearedMsg = 索引已成功清除。

    您现在可以重新索引文献库。
zotseek-indexing-rebuildTitle = 重建 ZotSeek 索引
zotseek-indexing-rebuildConfirmTitle = 重建 ZotSeek 索引
zotseek-indexing-rebuildConfirmMsg = 重建将清除所有文献库和模型的 ZotSeek 索引。下一步将确认要重新索引的文献库。

    继续？
zotseek-indexing-rebuildScope = 清除全部索引并仅使用当前模型重建{ $scope }中符合条件的条目？清除后中止可能导致索引不完整。
zotseek-indexing-rebuildingTitle = 正在重建 ZotSeek 索引
zotseek-indexing-clearingExisting = 正在清除现有索引...
zotseek-indexing-existingCleared = 现有索引已清除
zotseek-indexing-loading = 加载中...
zotseek-indexing-alreadyInProgress = 索引已在进行中...
zotseek-indexing-selectItems = 请选择要索引的条目。
zotseek-indexing-selectCollection = 请先选择一个合集。

    （在左侧边栏中点击一个合集）
zotseek-indexing-emptyCollection = 合集"{ $name }"没有可索引的条目。
zotseek-indexing-emptyCollections = 选定的 { $count } 个合集没有可索引的条目。
zotseek-indexing-updateTitle = ZotSeek - 更新文献库索引
zotseek-indexing-updateConfirmMsg = ZotSeek 将检查{ $scope }中每个条目的所选来源。
zotseek-indexing-scopeUser = 您的个人文献库
zotseek-indexing-scopeAll = 您的所有文献库（个人 + 群组）

# 启动时检测到先前中断的索引任务时显示的恢复提示。
zotseek-resume-title = ZotSeek - 恢复索引
zotseek-resume-message = 上一次索引被中断。使用这些设置重新检查{ $scope }中的 { $count } 个条目吗？
zotseek-resume-scopeLibrary = 您的所有文献库
zotseek-resume-scopeUserLibrary = 您的个人文献库
zotseek-resume-scopeCollection = "{ $name }" 收藏夹
zotseek-resume-scopeCollections = 选定的 { $count } 个合集
zotseek-resume-scopeNotes = 已索引且含笔记的条目

# “将笔记文本加入索引”：重新索引已在索引中的条目，以加入其笔记文本。
# “更新文献库索引”会跳过这些条目，因此若不使用此功能，该偏好设置只会对开启之后才索引的条目生效。
zotseek-notesBackfill-disabled = “同时索引子笔记”已关闭，没有可加入的笔记文本。

    请先在“设置 → ZotSeek”中开启，然后再运行一次。
zotseek-notesBackfill-scanning = 正在查找已索引且含笔记的条目...
zotseek-notesBackfill-none = 没有已索引的条目需要加入笔记。尚未索引的条目会在“更新文献库索引”时一并索引其笔记。
zotseek-notesBackfill-title = ZotSeek - 为已索引项目添加笔记文本
zotseek-notesBackfill-confirmMsg = ZotSeek 将重新检查 { $count } 个含笔记的已索引条目的所选来源，并复用相同段落的向量。

    继续？

zotseek-repair-title = ZotSeek - 检查并修复索引
zotseek-repair-incompleteScope = 只能检查当前可访问的文献。其他文献可用后，请再次运行修复。
zotseek-repair-confirmMsg = ZotSeek 将重新检查 { $count } 个已索引条目的全部所选来源，复用相同段落的向量，并在移除范围外的段落前请求确认。

    大约需要 { $hours ->
        [0] { $minutes } 分钟
       *[other] { $hours } 小时
    }，在较慢的电脑上会更久。它在后台运行：您可以继续工作、暂停或取消，也可以退出 Zotero 并在下次启动时继续。继续？
zotseek-repair-selected = 仅所选的已索引条目
zotseek-repair-entire = 此索引中的所有可访问条目
zotseek-repair-noneSelected = 所选条目尚未使用当前模型建立索引。请先为所选条目建立索引。
zotseek-repair-model = 请选择本次修复使用的模式，模型为 { $model }。此操作不会更改偏好设置。
zotseek-repair-full = { zotseek-pref-fullPaper }
zotseek-repair-summary = { zotseek-pref-abstractOnly }
zotseek-repair-notes = 包含子笔记
zotseek-repair-notesOff = 子笔记已禁用。请先在设置中启用子笔记以修复其段落。
zotseek-repair-incomplete = 检查未完成
zotseek-repair-excluded = 已由标签排除 { $count } 个条目。移除排除标签即可检查这些条目。
zotseek-repair-pages = 第 { $pages } 页
zotseek-repair-summaryRetry = 解决以下问题后需重试的条目数 · { $retry }
zotseek-repair-detail-missing = 来源不可用。请恢复文件后重试。
zotseek-repair-detail-unreadable = 读取失败。请在 Zotero 中检查来源后重试。
zotseek-repair-detail-unverified = 无法验证文本。请恢复原件或刷新文本缓存后重试。
zotseek-repair-detail-unknown = 无法确认来源或页数。请检查原件并在 Zotero 加载完成后重试。
zotseek-repair-detail-history = 无法确定此请求之前的覆盖情况。
zotseek-repair-detail-missingPassage = 已恢复缺失的段落。
zotseek-repair-detail-damagedPassage = 已更正不一致的文本或链接。
zotseek-repair-detail-changed = 已更新索引内容。
zotseek-repair-detail-invalidVector = 已存向量无效。请恢复来源后重试。
zotseek-repair-detail-embedding = 生成向量失败。请检查模型后重试。
zotseek-repair-detail-limited = 已达到段落上限。请提高上限后再次修复以纳入更多文本。
zotseek-repair-detail-removed = 此来源键已不再关联。已移除相应段落。
zotseek-repair-detail-concurrent = 检查期间发生变更。请重新运行更新。
zotseek-repair-detail-reduction = 移除操作需要确认。请检查范围后重试。
zotseek-repair-detail-retained = 已推迟更新并保留仍可用的已验证段落。
zotseek-repair-detail-partial = 首次覆盖不完整。已保留已验证的段落。
zotseek-indexing-source-summary = 文献记录
zotseek-indexing-source-attachment = 附件
zotseek-repair-replaceIntent = 另一次修复正在等待恢复。要将其替换为本次请求吗？启动时将不再提示恢复之前的修复。
zotseek-repair-detail-rebuiltVector = 已替换无效的向量。
zotseek-repair-none = 当前嵌入模型下尚无已索引的条目，无需检查。
zotseek-repair-starting = 正在准备检查...
zotseek-repair-checking = 正在检查第 { $current } / { $total } 个条目
zotseek-repair-complete = 已验证请求范围
zotseek-repair-summaryChecked = 已检查 { $checked } 个条目，修复 { $repaired } 个
zotseek-repair-summaryChunks = 新嵌入 { $embedded } 个段落，复用 { $reused } 个
zotseek-repair-cancelled = 索引检查已取消
zotseek-repair-modelChanged = 嵌入模型已更改，检查已停止。请从菜单重新运行。
zotseek-repair-failed = 索引检查失败：{ $error }
zotseek-repair-offer-title = ZotSeek - 检查您的索引
zotseek-repair-offer-message = ZotSeek 可以检查当前索引中缺失的段落和失效的链接。

    它会重新读取当前模型下已索引的 { $count } 个条目，只重写需要修复的条目。大约需要 { $hours ->
        [0] { $minutes } 分钟
       *[other] { $hours } 小时
    }，在较慢的电脑上会更久。它在后台运行：您可以继续工作、暂停或取消，也可以退出 Zotero 并在下次启动时继续。

    您也可以稍后从 ZotSeek 菜单运行：检查并修复索引。
zotseek-repair-offer-checkNow = 立即检查
zotseek-repair-offer-later = 稍后
zotseek-repair-resumeMessage = 上一次“检查并修复索引”被中断。现在重新检查 { $count } 个已索引条目？

    已修复的条目不会被重写。
zotseek-indexing-noItemsSelected = 未选择条目
zotseek-indexing-removedItems = 已从所有模型的索引中移除 { $count } 个条目。
zotseek-indexing-notInIndex = 移除 0 个条目。所选条目均不在索引中。
zotseek-indexing-removeFailed = 从索引中移除失败
zotseek-indexing-mode = 索引模式：{ $mode }
zotseek-indexing-checking = 正在检查已索引的条目...
zotseek-indexing-skippedExcluded = 已跳过 { $count } 个排除或不可用的条目
zotseek-indexing-skippedIndexed = 已跳过 { $count } 个未更改的条目
zotseek-indexing-nothingToIndex = 没有需要保存的新段落。
zotseek-indexing-loadingModel = 正在加载AI模型（Transformers.js）...
zotseek-indexing-modelLoaded = AI模型已加载
zotseek-indexing-batchExtracting = 批次 { $current }/{ $total }：正在提取文本...
zotseek-indexing-batchEmbedding = 批次 { $current }/{ $total }：正在生成嵌入向量...
zotseek-indexing-batchEmbeddingChunks = 批次 { $current }/{ $total }：嵌入分块
zotseek-indexing-chunksFailed = ⚠ { $count } 个分块已跳过：{ $items }。下次运行时将重试这些条目。
zotseek-indexing-extractionFailed = ⚠ 未能完整读取的条目数 · { $count }（{ $items }）
zotseek-indexing-batchSaving = 批次 { $current }/{ $total }：正在保存检查点...
zotseek-indexing-checkpoint = 检查点 { $current }/{ $total } · 成功处理的条目数 { $items } · 已保存的段落数 { $chunks }
zotseek-indexing-complete = 索引完成！
zotseek-indexing-completeNew = 本次操作成功处理的条目数 · { $count }
zotseek-indexing-completeChunks = 本次操作保存的段落数 · { $count }
zotseek-indexing-completeDuration = 时长：{ $duration }
zotseek-indexing-completeNoContent = { $count } 个条目没有可用内容。
zotseek-indexing-retainedPdfs = 无法完整读取 { $count } 个条目的 PDF。已保留原有索引记录。请查看调试日志后重试。
zotseek-indexing-retainedSnapshots = 无法读取 { $count } 个条目的网页快照。已保留原有文本。文件恢复可用后，请再次更新索引。
zotseek-indexing-completeUnchanged = 所请求内容未变的条目数 · { $count }
zotseek-indexing-completeFailed = 未能完整读取的条目数 · { $count }。请查看调试日志。
zotseek-indexing-completeTruncated = 有 { $count } 个条目仅部分编入索引。若要包含更多段落，请提高每篇文献的最大分块数并运行“验证并修复索引”。
zotseek-indexing-completeWarnings = 索引已完成，但存在警告。请查看下方详情。
zotseek-indexing-completeSuccess = 索引已成功完成！
zotseek-indexing-cancelled = 索引已取消
zotseek-indexing-failed = 索引失败：{ $error }
zotseek-indexing-progressTitle = ZotSeek
zotseek-indexing-autoResult = 已索引 { $indexed } 条，部分索引 { $partial } 条，未更改 { $unchanged } 条，跳过 { $skipped } 条，失败 { $failed } 条。
zotseek-indexing-autoInterrupted = 发生错误前，已索引 { $indexed } 条，部分索引 { $partial } 条。
zotseek-indexing-progressItem = 正在索引：{ $title }
zotseek-indexing-progressLoadingModel = 正在加载模型...
zotseek-indexing-allExcluded = 没有符合索引条件的条目。
zotseek-indexing-extracting = 正在提取...
zotseek-indexing-noContent = ✗ 未找到内容
zotseek-indexing-alreadyUpToDate = ✓ 已是最新
zotseek-indexing-embedding = 嵌入 { $current }/{ $total }...
zotseek-indexing-saving = 正在保存...
zotseek-indexing-chunksIndexed = ✓ { $count } 个分块已索引
zotseek-indexing-chunksIndexedWithFailed = ⚠ { $count } 个分块已索引（{ $failed } 个失败）

## Export to Collection (issue #28)

# Keys referenced via data-l10n-id on XUL elements use the .attr = value form
# so Fluent sets the named attribute instead of wiping the element's children.
# Keys consumed via formatValueSync / getString() from JS stay as plain key = text.

zotseek-export-saveAsCollection =
    .label = Save Results as Collection
zotseek-export-addToCollectionNew =
    .label = New collection...
zotseek-export-dialogTitle =
    .title = Save Results as Collection
zotseek-export-nameLabel =
    .value = Collection name:
zotseek-export-libraryLabel =
    .value = Library:
zotseek-export-ok =
    .label = Save
zotseek-export-cancel =
    .label = Cancel
zotseek-export-itemcountSimple = { $count } items → { $destination }
zotseek-export-itemcountFiltered = { $kept } of { $total } items → { $destination } ({ $reasons })
zotseek-export-reasonOtherLibrary = { $count } in other libraries
zotseek-export-reasonDeleted = { $count } deleted
zotseek-export-itemcountEmpty = No items to add.
zotseek-export-statusExported = Added { $count } items to "{ $name }".
zotseek-export-statusExportedSkipped = Added { $count } items to "{ $name }", { $skipped } skipped.
zotseek-export-statusFailed = Failed to save results as collection.

# Indexing and repair window
zotseek-progress-pause = 暂停
zotseek-progress-resume = 继续
zotseek-progress-cancel = 取消
zotseek-progress-close = 关闭
zotseek-progress-paused = 已暂停
zotseek-progress-eta = 剩余时间
zotseek-progress-starting = 正在开始…

## Preferences
zotseek-prefs-group-status = 状态
zotseek-prefs-group-models = 模型
zotseek-prefs-group-indexing = 索引
zotseek-prefs-group-search = 搜索
zotseek-prefs-group-maintenance = 集成与维护
zotseek-prefs-exclusions = 排除项
zotseek-pref-embeddingModelTitle = 嵌入模型
zotseek-pref-manageModelsTitle = 管理已下载的模型

## Model and server controls

zotseek-server-title = 本地推理服务器
zotseek-server-intro = 通过兼容 OpenAI 的 API 使用本机上由 LM Studio、Ollama、llama.cpp 或 vLLM 提供的嵌入模型。仅允许本地连接。
zotseek-server-url =
    .value = 服务器网址
zotseek-server-test =
    .label = 测试连接
zotseek-server-secret = API 密钥（可选）
zotseek-server-model =
    .value = 模型
zotseek-server-add =
    .label = 添加模型
zotseek-server-queryPrefix = 查询前缀
zotseek-server-docPrefix = 文档前缀
zotseek-server-prefixHint = Nomic 和 E5 等已知模型系列会自动填充这些字段。其他模型请留空，除非模型说明中建议使用前缀。
zotseek-server-connecting = 正在连接…
zotseek-server-available = 已连接。请选择要测试的模型（共 { $count } 个）。
zotseek-server-empty = 已连接。请先在服务器上加载模型。
zotseek-server-choose = 选择模型…
zotseek-server-auth = HTTP { $status }。请检查 API 密钥并重新测试连接。
zotseek-server-testing = 正在测试 { $name }…
zotseek-server-noVector = { $name } 未返回向量。
zotseek-server-tested = { $name }（{ $dims } 维）。请检查前缀并选择“添加模型”。
zotseek-server-chat = 这似乎是聊天模型，搜索质量可能较低。
zotseek-server-added = 已添加模型。请在“嵌入模型”菜单中选择它。
zotseek-action-error = 操作失败 — { $error }
zotseek-model-download = 下载模型
zotseek-model-downloadPrompt = 从 huggingface.co 下载 { $model }（约 { $size } MB）？不会发送文库数据。
zotseek-model-downloadStart = 正在下载 { $model }…
zotseek-model-downloadFile = 正在下载 { $model }，第 { $done } 个文件，共 { $total } 个
zotseek-model-fill = 补全模型索引
zotseek-model-fillPrompt = 是否使用此模型为本地索引中符合条件的条目（{ $count } 个）建立索引？
zotseek-model-startFailed = 无法启动索引。请重新打开设置并重试。
zotseek-model-bundled = 内置
zotseek-model-downloaded = 已下载
zotseek-model-downloadSize = 下载 · { $size } MB
zotseek-model-multilingual = 多语言
zotseek-model-coverage = 只有本地索引中已有的条目符合条件。如需包含新条目，请更新文献库。
zotseek-model-noWork = 此模型没有需要处理的合格条目。
zotseek-model-busy = 正在后台索引…
zotseek-model-left = 补全模型索引（{ $count } 个）
zotseek-model-stats = 条目 { $items } · 段落 { $chunks } · { $mb } MB
zotseek-model-remove = 移除
zotseek-model-removeTitle = 移除模型
zotseek-model-keepBuiltIn = 不能移除内置模型。
zotseek-model-keepActive = 请先切换到另一个模型再移除此模型。
zotseek-model-removeServer = 从 ZotSeek 移除 { $model } 及其索引向量？服务器不受影响。
zotseek-model-removeLocal = 移除 { $model } 的文件及其索引向量？
zotseek-model-removeHint = 移除下载的模型也会删除其向量。内置模型和当前模型受保护。
zotseek-model-active = 当前使用
zotseek-model-server = 服务器 · { $url }
zotseek-model-lookup = 正在查找条目…
zotseek-indexing-clearFailed = 无法清空索引 — { $error }
zotseek-indexing-missing = 未索引的条目
zotseek-indexing-offer = 立即索引“{ $title }”？
zotseek-indexing-batchItem = 批次 { $current }/{ $total } — { $title }
zotseek-indexing-compacted = 从 { $before } MiB 压缩到 { $after } MiB，节省 { $saved } MiB。
zotseek-search-andOperator = 与
zotseek-search-orOperator = 或
zotseek-search-notLocal = 此条目不在本地 Zotero 文献库中。
zotseek-search-selectedCount = 已在文献库中选择 { $count } 个条目
zotseek-search-missingCount = 本地文献库中缺少 { $count } 个条目
zotseek-search-openFailed = 无法在 Zotero 中打开此条目。
zotseek-search-dialogFailed = 无法打开搜索窗口。
zotseek-search-addFailed = 无法将条目添加到分类。
zotseek-export-results = ZotSeek 搜索结果
zotseek-export-similarResults = ZotSeek 相似结果
zotseek-export-similarTitle = ZotSeek 与“{ $title }”相似的结果
zotseek-server-failed = 连接失败

zotseek-indexing-source-html = HTML 快照
zotseek-indexing-source-pdf = PDF
zotseek-indexing-source-note = 子笔记
zotseek-indexing-reduceConfirm = 是否删除所选条目和模型中以下来源的段落？{ $sources }。Zotero 文件和其他模型不受影响。
zotseek-indexing-reductionDeferred = 删除段落前需要确认 { $count } 个条目。请运行更新。
zotseek-indexing-repairScope = 使用 { $mode } 模式和模型 { $model }。包含子笔记？{ $notes }
