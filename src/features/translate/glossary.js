// 站点专属界面术语表：解决 GitHub 等开发者站点上的短标签/功能按钮
// 被通用翻译引擎直译失真（如 Issues→议题、Actions→动作、Packages→套餐、
// Stars→星星、Mar→行进、May→可能、TypeScript→打字稿）。
// 仅对精确匹配的界面标签生效，不干扰正常长句与文章正文，零网络开销。

const GITHUB_ZH = Object.freeze({
  // 仓库主导航栏
  'code': '代码',
  'issues': '议题 (Issues)',
  'pull requests': '拉取请求 (PR)',
  'pull request': '拉取请求',
  'actions': '自动化 (Actions)',
  'projects': '项目看板',
  'wiki': '维基文档',
  'security': '安全',
  'insights': '统计洞察',
  'settings': '设置',
  'discussions': '讨论区',
  'models': '模型',

  // 个人主页与通用导航
  'overview': '概览',
  'repositories': '仓库',
  'following': '正在关注',
  'followers': '粉丝',
  'achievements': '成就',
  'highlights': '精选',
  'pinned': '置顶项目',
  'customize your pins': '自定义置顶项目',
  'popular repositories': '热门仓库',
  'your repositories': '你的仓库',
  'your stars': '你的标星',
  'your gists': '你的代码片段',
  'dashboard': '仪表盘',
  'explore': '发现',
  'marketplace': '应用市场',
  'notifications': '通知',
  'sign in': '登录',
  'sign up': '注册',
  'sign out': '退出登录',
  'edit profile': '编辑资料',

  // 贡献图与动态
  'contribution settings': '贡献设置',
  'contribution activity': '贡献动态',
  'show more activity': '查看更多动态',
  'learn how we count contributions': '了解贡献统计方式',
  'less': '少',
  'more': '多',
  'day of week': '星期',
  'jan': '1月', 'feb': '2月', 'mar': '3月', 'apr': '4月',
  'may': '5月', 'jun': '6月', 'jul': '7月', 'aug': '8月',
  'sep': '9月', 'oct': '10月', 'nov': '11月', 'dec': '12月',
  'sun': '周日', 'mon': '周一', 'tue': '周二', 'wed': '周三',
  'thu': '周四', 'fri': '周五', 'sat': '周六',

  // 仓库操作与状态
  'watch': '关注',
  'unwatch': '取消关注',
  'watching': '已关注',
  'watchers': '关注者',
  'fork': '派生 (Fork)',
  'forks': '派生',
  'forked from': '派生自',
  'star': '标星',
  'starred': '已标星',
  'stars': '标星',
  'sponsor': '赞助',
  'sponsors': '赞助者',
  'pin': '置顶',
  'unpin': '取消置顶',
  'public': '公开',
  'private': '私有',
  'public template': '公开模板',
  'use this template': '使用此模板',
  'activity': '动态',
  'used by': '被以下项目使用',
  'contributors': '贡献者',
  'languages': '语言构成',
  'releases': '发行版',
  'release': '发行版',
  'packages': '软件包',
  'deployments': '部署记录',
  'environments': '环境',
  'about': '关于',
  'readme': '说明文档',
  'license': '开源协议',
  'contributing': '贡献指南',
  'code of conduct': '行为准则',
  'security policy': '安全策略',

  // 代码浏览与 Git 操作
  'branches': '分支',
  'branch': '分支',
  'tags': '标签',
  'tag': '标签',
  'commits': '提交记录',
  'commit': '提交',
  'commit history': '提交历史',
  'history': '历史记录',
  'blame': '逐行追溯',
  'raw': '源文件',
  'compare': '对比差异',
  'go to file': '转到文件',
  'add file': '添加文件',
  'create new file': '新建文件',
  'upload files': '上传文件',
  'download zip': '下载 ZIP',
  'open with github desktop': '用 GitHub Desktop 打开',
  'copy path': '复制路径',
  'copy permalink': '复制永久链接',
  'latest commit': '最新提交',
  'view code': '查看代码',
  'preview': '预览',
  'edit': '编辑',
  'delete': '删除',

  // Issue / PR 流程
  'new issue': '新建议题',
  'new pull request': '新建拉取请求',
  'create pull request': '创建拉取请求',
  'open': '开启中',
  'closed': '已关闭',
  'merged': '已合并',
  'draft': '草稿',
  'ready for review': '可开始审阅',
  'assignees': '负责人',
  'labels': '标签',
  'milestone': '里程碑',
  'reviewers': '审阅人',
  'development': '关联开发',
  'merge pull request': '合并拉取请求',
  'squash and merge': '压缩并合并',
  'rebase and merge': '变基并合并',
  'close issue': '关闭议题',
  'reopen issue': '重新开启议题',
  'close pull request': '关闭拉取请求',
  'comment': '评论',
  'review changes': '提交审阅',
  'files changed': '变更文件',
  'checks': '检查项',
  'conversation': '讨论',
});

// 编程语言与技术专有名词：在 GitHub 上保持原样，避免被翻成「超文本标记语言 / 打字稿」
const GITHUB_KEEP = new Set([
  'html', 'css', 'scss', 'less', 'javascript', 'typescript', 'python', 'java',
  'go', 'golang', 'rust', 'c', 'c++', 'c#', 'php', 'ruby', 'swift', 'kotlin', 'dart',
  'shell', 'powershell', 'bash', 'sql', 'vue', 'svelte', 'astro', 'json',
  'yaml', 'toml', 'xml', 'markdown', 'dockerfile', 'makefile', 'cmake',
  'jupyter notebook', 'objective-c', 'scala', 'elixir', 'erlang', 'haskell',
  'lua', 'perl', 'r', 'matlab', 'solidity', 'zig', 'nix', 'wgsl', 'glsl',
  'react', 'next.js', 'nextjs', 'vite', 'webpack', 'node.js', 'nodejs', 'deno', 'bun',
  'docker', 'kubernetes', 'k8s', 'nginx', 'redis', 'mysql', 'postgresql', 'postgres',
  'mongodb', 'sqlite', 'git', 'github', 'gitlab', 'npm', 'pnpm', 'yarn',
  'api', 'sdk', 'cli', 'ui', 'ux', 'http', 'https', 'grpc', 'graphql', 'rest',
  'oauth', 'jwt', 'linux', 'windows', 'macos', 'android', 'ios',
  'spring', 'spring boot', 'django', 'flask', 'fastapi', 'pytorch', 'tensorflow',
]);

export function isGitHubHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'github.com' || h.endsWith('.github.com');
}

function matchBody(body) {
  const low = body.toLowerCase();
  if (GITHUB_KEEP.has(low)) return body;
  if (GITHUB_ZH[low]) return GITHUB_ZH[low];

  // 带计数后缀的标签：Repositories 10 / Stars 30 / Issues 5
  const countSuffix = body.match(/^([a-z ]+?)\s+(\d[\d,.kmb]*)$/i);
  if (countSuffix) {
    const label = GITHUB_ZH[countSuffix[1].trim().toLowerCase()];
    if (label) return `${label} ${countSuffix[2]}`;
  }

  // 带计数前缀的标签：5 followers / 4 following / 30 stars
  const countPrefix = body.match(/^(\d[\d,.kmb]*)\s+([a-z ]+)$/i);
  if (countPrefix) {
    const label = GITHUB_ZH[countPrefix[2].trim().toLowerCase()];
    if (label) return `${countPrefix[1]} ${label}`;
  }

  // 贡献统计：134 contributions in the last year
  const contrib = body.match(/^([\d,]+)\s+contributions?\s+in\s+the\s+last\s+year$/i);
  if (contrib) return `过去一年共 ${contrib[1]} 次贡献`;

  return null;
}

/**
 * 仅精确匹配界面短标签（允许前后带 [[L<n>]] 链接占位符），
 * 不改写普通正文句子。命中返回译文（或原样保留的技术词），未命中返回 null。
 */
export function lookupSiteGlossary(text, targetCode, hostname) {
  if (!String(targetCode || '').startsWith('zh')) return null;
  if (!isGitHubHost(hostname)) return null;
  const raw = String(text || '');
  const m = raw.match(/^(\s*(?:\[\[L\d+\]\]\s*)*)(.*?)(\s*(?:\[\[L\d+\]\]\s*)*)$/);
  if (!m) return null;
  const lead = m[1] || '';
  const body = (m[2] || '').replace(/\s+/g, ' ').trim();
  const tail = m[3] || '';
  if (!body || /\[\[L\d+\]\]/.test(body)) return null;
  const hit = matchBody(body);
  if (!hit) return null;
  return `${lead}${hit}${tail}`;
}
