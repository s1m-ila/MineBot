/**
 * MINECRAFT AFK / HUNTER MINI-AI BOT
 * - 3D A* поиск пути (обход стен, лавы, пропастей, паркур через 1-блочные ямы/ступеньки)
 * - Зрение по линии взгляда + память цели: выбирает видимую цель и преследует до убийства
 * - Корректное плавное наведение взглядом на цель и точные удары в хитбокс
 */

const net = require('net');
const dns = require('dns');
const readline = require('readline');
const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');
const { createHunterAI, parseForcedTargetList } = require('./ai');

const CONFIG = {
  host: 'ClearShool.aternos.me',
  port: 12188,
  username: 'CircleBot',
  password: 'BotPassword123',
  version: '1.21.11',
  proxy: {
    enabled: true,
    host: '127.0.0.1',
    port: 2080,
    fallbackDirect: true,
    timeoutMs: 4000
  },
  reconnectDelay: 10000
};

let bot = null;
let ai = null;
let aiEnabled = true;
let forcedTargets = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function equipBestWeapon() {
  if (!bot) return;
  try {
    const items = bot.inventory.items();
    const order = [
      'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
      'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'
    ];
    for (const name of order) {
      const item = items.find((i) => i.name === name);
      if (item) {
        bot.equip(item, 'hand').catch(() => {});
        return;
      }
    }
  } catch (_) {}
}

function printConsoleHelp() {
  console.log('[Консоль] Доступные команды:');
  console.log('  help                              — показать список команд');
  console.log('  onAi                              — включить ИИ бота');
  console.log('  offAi                             — выключить ИИ бота');
  console.log('  setTarget <ник|UUID>[, ...]       — принудительно охотиться на цель/список (даже после её смерти)');
  console.log('  setTarget clear                   — сбросить принудительные цели и вернуться к обычному поиску');
  console.log('  setTarget                         — показать текущий список принудительных целей');
}

function handleConsoleCommand(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  const firstSpace = trimmed.search(/\s/);
  const cmd = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const argsText = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();

  if (cmd === 'help') {
    printConsoleHelp();
    return;
  }

  if (cmd === 'onai') {
    if (aiEnabled && ai && ai.isRunning()) {
      console.log('[Консоль] ИИ уже включён.');
      return;
    }
    aiEnabled = true;
    if (bot && ai && bot.entity) {
      equipBestWeapon();
      ai.start();
      console.log('[Консоль] ИИ включён.');
    } else {
      console.log('[Консоль] ИИ включён — запустится автоматически после спавна.');
    }
    return;
  }

  if (cmd === 'offai') {
    if (!aiEnabled && (!ai || !ai.isRunning())) {
      console.log('[Консоль] ИИ уже выключен.');
      return;
    }
    aiEnabled = false;
    if (ai) ai.stop();
    console.log('[Консоль] ИИ выключен.');
    return;
  }

  if (cmd === 'settarget') {
    if (!argsText) {
      if (forcedTargets.length === 0) {
        console.log('[Консоль] Принудительные цели не заданы. Использование: setTarget <ник|UUID>[, ...] | setTarget clear');
      } else {
        console.log(`[Консоль] Текущие принудительные цели (${forcedTargets.length}): ${forcedTargets.join(', ')}`);
      }
      return;
    }

    const lowerArgs = argsText.toLowerCase();
    if (lowerArgs === 'clear' || lowerArgs === 'off' || lowerArgs === 'none' || lowerArgs === 'reset') {
      forcedTargets = [];
      if (ai) ai.clearForcedTargets();
      console.log('[Консоль] Список принудительных целей очищен. Бот вернулся к обычному поиску.');
      return;
    }

    const parsed = parseForcedTargetList(argsText);
    if (parsed.size === 0) {
      console.log('[Консоль] Не удалось распознать ни одной цели. Использование: setTarget <ник|UUID>[, ...]');
      return;
    }

    forcedTargets = parsed.raw.slice();
    if (ai) {
      ai.setForcedTargets(forcedTargets);
    }
    console.log(`[Консоль] Принудительная охота установлена (${forcedTargets.length}): ${forcedTargets.join(', ')}`);
    if (!aiEnabled) {
      console.log('[Консоль] Внимание: ИИ сейчас выключен. Введите onAi для запуска.');
    }
    return;
  }

  console.log(`[Консоль] Неизвестная команда: "${trimmed}". Введите help для списка команд.`);
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});
rl.on('line', handleConsoleCommand);

function connectDirect(client, host, port) {
  const targetPort = port || 25565;
  const targetHost = host || 'localhost';

  if (targetPort === 25565 && net.isIP(targetHost) === 0 && targetHost !== 'localhost') {
    dns.resolveSrv(`_minecraft._tcp.${targetHost}`, (err, addresses) => {
      if (!err && addresses && addresses.length > 0) {
        client.setSocket(net.connect(addresses[0].port, addresses[0].name));
      } else {
        client.setSocket(net.connect(targetPort, targetHost));
      }
    });
    return;
  }

  client.setSocket(net.connect(targetPort, targetHost));
}

function isProxyEnabled() {
  return Boolean(
    CONFIG.proxy &&
    CONFIG.proxy.enabled &&
    CONFIG.proxy.host &&
    CONFIG.proxy.port &&
    !process.argv.includes('--no-proxy') &&
    process.env.USE_PROXY !== 'false'
  );
}

function createBot() {
  console.log(`[Система] Запуск бота ${CONFIG.username}...`);

  const botOptions = {
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    version: CONFIG.version
  };

  if (isProxyEnabled()) {
    botOptions.connect = (client) => {
      SocksClient.createConnection({
        proxy: { host: CONFIG.proxy.host, port: CONFIG.proxy.port, type: 5 },
        command: 'connect',
        destination: { host: CONFIG.host, port: CONFIG.port },
        timeout: CONFIG.proxy.timeoutMs ?? 4000
      }, (err, info) => {
        if (err) {
          if (CONFIG.proxy.fallbackDirect !== false) {
            console.warn(`[Proxy] Прокси недоступен (${err.message}). Подключаюсь напрямую...`);
            connectDirect(client, CONFIG.host, CONFIG.port);
            return;
          }
          console.error('[Proxy Ошибка]', err.message);
          client.emit('error', err);
          return;
        }
        client.setSocket(info.socket);
        client.emit('connect');
      });
    };
  } else {
    console.log(`[Сеть] Прокси отключён — подключаюсь напрямую к ${CONFIG.host}:${CONFIG.port}`);
  }

  bot = mineflayer.createBot(botOptions);
  ai = createHunterAI(bot, {
    sightRange: 28,
    attackReach: 2.85,
    tickMs: 50,
    forcedTargets
  });

  function startBotAI() {
    if (!aiEnabled) {
      console.log('[AI] ИИ отключён командой offAi — автозапуск пропущен.');
      return;
    }
    if (!bot || !ai || ai.isRunning()) return;
    bot.chat('/spawn');
    equipBestWeapon();
    ai.start();
  }

  // --- 1. АВТОРИЗАЦИЯ ---
  bot.on('messagestr', (msg) => {
    if (!msg.trim()) return;
    console.log(`[Чат] ${msg}`);
    const text = msg.toLowerCase();

    if (text.includes('/register') || text.includes('/reg')) {
      console.log('[Auth] Регистрируюсь...');
      bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
    } else if (text.includes('successful') || text.includes('успешно') || text.includes('logged in')) {
      console.log('[Auth] Успешный вход!');
      startBotAI();
    }
  });

  // --- 2. SPAWN ---
  bot.once('spawn', async () => {
    console.log('[Мир] Бот заспавнился!');
    await sleep(1500);
    if (!bot || bot._client.ended) return;
    bot.chat(`/login ${CONFIG.password}`);
    await sleep(1500);
    if (!bot || bot._client.ended) return;
    startBotAI();
  });

  // --- 3. ОРУЖИЕ ---
  bot.on('playerCollect', () => equipBestWeapon());

  bot.on('kicked', (reason) => {
    if (ai) ai.stop();
    console.log('[Кик]', JSON.stringify(reason));
  });

  bot.on('error', (err) => {
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') console.error('[Ошибка]', err.message);
  });

  bot.on('end', (reason) => {
    console.log(`[Отключение] ${reason}. Перезаход через ${CONFIG.reconnectDelay / 1000} сек...`);
    if (ai) ai.stop();
    ai = null;
    bot = null;
    setTimeout(createBot, CONFIG.reconnectDelay);
  });
}

createBot();
