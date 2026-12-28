/**
 * 豆包 CLI 对话网关：让「与 AI 对话 / 优化提示词」也能走命令行，不再依赖豆包工作客户端。
 *
 * 为什么单独一个文件：生成那条链路（tasks.js → makeGateway）用的是客户端/外部网关，
 * 这里只服务 Agent 对话，两边互不拖累。接口形状跟 DoubaoWorkGateway 对齐，
 * server.js 里换个工厂函数就能用，不用改对话的解析逻辑。
 */
const fs = require('node:fs');
const path = require('node:path');
const { runCli, resolveCliExe } = require('./cli_bridge');
const { resolveCliModel } = require('./cli_models');

/** 读 CLI 自己存的登录账号，跟工作台 wb_cli.py 读的是同一份，不用跑命令，秒回。 */
function cliAccount() {
  try {
    const root = process.env.LOCALAPPDATA || '';
    const file = path.join(root, 'doubao_cli', 'doubao-cli-pc-login', 'account');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const uid = String((data && data.user_id) || '');
    if (!uid) return { known: true, loggedIn: false, mode: 'cli' };
    return { known: true, loggedIn: true, tail: uid.slice(-4), mode: 'cli' };
  } catch {
    return { known: false, loggedIn: false, mode: 'cli' };
  }
}

class CliGateway {
  constructor({ rootDir, dataDir, model = '' } = {}) {
    this.kind = 'cli';
    this.rootDir = rootDir || '';
    this.dataDir = dataDir || '';
    this.model = String(model || '').trim();   // 设置里选的语言模型（名字或 ID），空着就用命令行默认
    this.baseUrl = '豆包 CLI';
    this.lastUsage = null;   // CLI 不回传 token 用量，账本只记次数和字符数
    this.lastSessionId = ''; // 这次聊到的 CLI 会话号，下次接着聊用
  }

  available() {
    return Boolean(resolveCliExe());
  }

  async health() {
    const installed = this.available();
    const login = cliAccount();
    let error = '';
    if (!installed) error = '没找到豆包命令行：先装一下豆包 CLI 并登录';
    else if (login.known && !login.loggedIn) error = '豆包命令行还没登录：在工作台里扫码登录一次';
    return {
      ok: installed && !(login.known && !login.loggedIn),
      mode: 'cli',
      baseUrl: this.baseUrl,
      latency: 0,
      models: [],
      login,
      error,
      canLaunch: false,
    };
  }

  async loginStatus() {
    return cliAccount();
  }

  /** CLI 每次都是新开一段对话，没有客户端那种"绑在某个会话上"要清的东西。 */
  async resetSession() {
    return true;
  }

  /**
   * 把 system+user 拼成一段交给 CLI。CLI 是 agent，会自己动手，
   * 所以开头结尾都要摁住它：只写字，别生成图、别建文件。
   */
  async chat({ messages = [], timeoutMs = 240000, sessionId = '', model = '', json = true } = {}) {
    if (!this.available()) throw new Error('没找到豆包命令行：先装一下豆包 CLI 并登录');
    const login = cliAccount();
    if (login.known && !login.loggedIn) throw new Error('豆包命令行还没登录：在工作台里扫码登录一次');

    const body = messages
      .map((m) => (m.role === 'system' ? '【规则】\n' : '【需求】\n') + String(m.content || ''))
      .join('\n\n');
    const prompt = [
      '这是一个纯文字任务。不要生成图片或视频，不要创建、修改任何文件，也不要调用任何工具，直接把答案写在回复里。',
      body,
      json
        ? '最后再说一次：只输出要求里的那个 JSON 对象本身，不要 Markdown 代码块、不要解释、不要生成任何文件。'
        : '最后再说一次：直接写出回答正文本身，不要包成 JSON 对象、不要加 Markdown 代码块、不要生成任何文件。',
    ].join('\n\n');

    // 设置里选了模型就翻成命令行认的 ID 传下去；没选就让它用默认。
    let modelId = '';
    const wantedModel = String(model || this.model || '').trim();
    if (wantedModel && wantedModel !== '豆包 CLI 默认') {
      const hit = await resolveCliModel(wantedModel);
      if (!hit) throw new Error('选的模型「' + wantedModel + '」豆包这边认不出来，换一个模型试试');
      modelId = hit.id;
    }

    const workDir = path.join(this.dataDir || this.rootDir || '.', 'tmp', 'agent-' + Date.now());
    const runOnce = (resumeId) => runCli({
      prompt, workDir, timeoutMs, model: modelId,
      resumeSessionId: resumeId || '',
      latestOnly: true,
    });
    let result = await runOnce(sessionId);
    // 旧会话可能已经被清掉或过期：续不上就开新会话重试一次，不让整个对话卡死。
    if (!String(result.text || '').trim() && sessionId) result = await runOnce('');
    this.lastSessionId = String(result.sessionId || sessionId || '');
    const text = String(result.text || '').trim();
    if (text) return text;

    const why = {
      cli_not_found: '没找到豆包命令行：先装一下豆包 CLI 并登录',
      timeout: '豆包命令行超时了，再发一次试试',
      spawn_failed: '豆包命令行启动失败',
      child_error: '豆包命令行进程异常',
      no_url: '豆包命令行跑完了，但没拿到回答',
    }[result.reason] || ('豆包命令行没返回内容（' + (result.reason || '未知原因') + '）');
    throw new Error(why + (result.exportError ? '：' + result.exportError : ''));
  }
}

module.exports = { CliGateway, cliAccount };
