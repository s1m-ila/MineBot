const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');

// === КОНФИГУРАЦИЯ ===
const CONFIG = {
  host: 'ClearShool.aternos.me',
  port: 12188,
  username: 'CircleBot',
  password: 'BotPassword123',
  // version: '1.21.11', // Раскомментируйте и укажите точную версию сервера при необходимости
  proxy: {
    enabled: true,
    host: '127.0.0.1',
    port: 2080
  },
  reconnectDelay: 10000
};

let bot = null;
let isMoving = false;
let safetyTimer = null;

function createBot() {
  console.log(`[Система] Запуск бота ${CONFIG.username}...`);

  const botOptions = {
    host: CONFIG.host,
    port: CONFIG.port,
    username: CONFIG.username,
    version: CONFIG.version || false,
    hideErrors: false
  };

  if (CONFIG.proxy.enabled) {
    botOptions.connect = (client) => {
      SocksClient.createConnection({
        proxy: { host: CONFIG.proxy.host, port: CONFIG.proxy.port, type: 5 },
        command: 'connect',
        destination: { host: CONFIG.host, port: CONFIG.port }
      }, (err, info) => {
        if (err) {
          console.error('[Proxy Ошибка]', err.message);
          client.emit('error', err);
          return;
        }
        client.setSocket(info.socket);
        client.emit('connect');
      });
    };
  }

  bot = mineflayer.createBot(botOptions);

  // --- ПЕРЕХВАТ НАТИВНОГО DIALOG UI (1.21.6+) ---
  bot._client.on('show_dialog', (packet) => {
    console.log('[Dialog UI] Получен пакет show_dialog!');
    console.log(JSON.stringify(packet, null, 2));

    // Пробуем автоматически распарсить и ответить на диалог AuthMe
    try {
      submitAuthMeDialog(bot._client, packet, CONFIG.password);
    } catch (e) {
      console.error('[Dialog UI] Не удалось автоматически отправить ответ:', e.message);
    }
  });

  // Запасной вариант через чат (если сервер все же пришлет текстовую команду)
  const handleAuthMessage = (rawText) => {
    if (!rawText || !bot) return;
    const text = rawText.toString().toLowerCase();

    if (text.includes('/register') || text.includes('/reg')) {
      bot.chat(`/register ${CONFIG.password} ${CONFIG.password}`);
    } else if (text.includes('/login') || text.includes('/l ')) {
      bot.chat(`/login ${CONFIG.password}`);
    } else if (text.includes('successful') || text.includes('успешно') || text.includes('logged in')) {
      console.log('[Auth] Успешная авторизация!');
      startPatrol();
    }
  };

  bot.on('messagestr', (msg) => {
    console.log(`[Чат] ${msg}`);
    handleAuthMessage(msg);
  });

  // --- ДВИЖЕНИЕ ПО ТОЧНЫМ КООРДИНАТАМ ---
  async function startPatrol() {
    if (isMoving || !bot || !bot.entity) return;
    isMoving = true;

    await sleep(1500);
    if (!bot || !bot.entity) return;

    const center = bot.entity.position.clone();
    const radius = 2;
    console.log(`[Движение] Центр зафиксирован: X=${center.x.toFixed(1)}, Z=${center.z.toFixed(1)}`);

    const waypoints = [
      center.offset(radius, 0, radius),
      center.offset(-radius, 0, radius),
      center.offset(-radius, 0, -radius),
      center.offset(radius, 0, -radius)
    ];

    let currentPointIndex = 0;

    while (isMoving && bot && bot.entity) {
      const target = waypoints[currentPointIndex];
      await walkToPoint(target);
      currentPointIndex = (currentPointIndex + 1) % waypoints.length;
      await sleep(200);
    }
  }

  function walkToPoint(target) {
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (!bot || !bot.entity || !isMoving) {
          clearInterval(checkInterval);
          resolve();
          return;
        }

        const pos = bot.entity.position;
        const dx = target.x - pos.x;
        const dz = target.z - pos.z;
        const distance = Math.sqrt(dx * dx + dz * dz);

        if (distance < 0.3) {
          bot.setControlState('forward', false);
          clearInterval(checkInterval);
          resolve();
          return;
        }

        bot.lookAt(target.offset(0, 1.6, 0), true);
        bot.setControlState('forward', true);
      }, 50);
    });
  }

  bot.once('spawn', () => {
    console.log('[Мир] Бот заспавнился.');
    safetyTimer = setTimeout(() => {
      // Жесткая проверка, что бот еще в сети, чтобы не падал TypeError
      if (bot && bot.entity && !isMoving) {
        console.log('[Система] Запускаю движение по таймеру страховки...');
        startPatrol();
      }
    }, 5000);
  });

  bot.on('kicked', (reason) => {
    console.log('[Кик]', JSON.stringify(reason));
  });

  bot.on('error', (err) => {
    console.error('[Ошибка]', err.message);
  });

  bot.on('end', (reason) => {
    console.log(`[Отключение] Причина: ${reason}. Перезаход через ${CONFIG.reconnectDelay / 1000} сек...`);
    isMoving = false;
    if (safetyTimer) clearTimeout(safetyTimer);
    bot = null;
    setTimeout(createBot, CONFIG.reconnectDelay);
  });
}

// --- ФУНКЦИЯ АВТОЗАПОЛНЕНИЯ DIALOG UI ---
function submitAuthMeDialog(client, packet, password) {
  const rawStr = JSON.stringify(packet);
  
  // Ищем ID custom_click_action из кнопки подтверждения в пакете
  const idMatch = rawStr.match(/"id"\s*:\s*"(authme:[^"]+)"/);
  // Ищем ключи текстовых полей (inputs) в пакете
  const keyMatches = [...rawStr.matchAll(/"key"\s*:\s*"([^"]+)"/g)].map(m => m[1]);

  if (!idMatch) {
    console.log('[Dialog UI] Не найден authme ID в пакете. Скиньте вывод пакета выше, чтобы подставить точные ключи.');
    return;
  }

  const actionId = idMatch[1];
  const nbtFields = {};

  // Заполняем все найденные поля ввода паролем
  for (const key of keyMatches) {
    nbtFields[key] = { type: 'string', value: password };
  }

  console.log(`[Dialog UI] Отправляю custom_click_action: id="${actionId}", поля=${JSON.stringify(keyMatches)}`);

  client.write('custom_click_action', {
    id: actionId,
    payload: {
      type: 'compound',
      name: '',
      value: nbtFields
    }
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

createBot();
