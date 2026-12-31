export const PERMANENT_REMINDER_ROLES = new Set([
  "good",
  "evil",
  "executed",
  "custom",
  "storytellerMessage",
]);

export const NON_LEGACY_REMINDER_NAMES = new Set([
  "失去能力",
  "死亡",
  "死于今日",
  "死于处决",
  "已生效",
  "复活",
  "已投票",
  "未投票",
  "客死他乡",
]);

export const EXPIRY_OPTIONS = [
  { value: "auto", label: "自动默认" },
  { value: "none", label: "不提醒" },
  { value: "nextDawn", label: "下个黎明" },
  { value: "nextNight", label: "下个黄昏后" },
  { value: "secondNight", label: "后天黄昏后" },
];

export const EXPIRY_RULE_LABELS = {
  nextDawn: "下个黎明提醒移除",
  nextNight: "下个黄昏后（入夜）提醒移除",
  secondNight: "明天黄昏后（次夜）提醒移除",
  thirdNight: "三天三夜后提醒移除",
};

export function normalizePhaseIndex(phaseIndex) {
  const num = Number.parseInt(phaseIndex, 10);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Compute target phaseIndex when a reminder should trigger expiration alert.
 * Phase cycle: 0=夜晚, 1=黎明, 2=白天, 3=黄昏 (4 phases per day).
 */
export function computeExpirePhaseIndex(rule, createdPhaseIndex = 0) {
  const base = normalizePhaseIndex(createdPhaseIndex);
  const day = Math.floor(base / 4);
  const phase = base % 4;
  switch (rule) {
    case "nextDawn":
      return phase < 1 ? day * 4 + 1 : (day + 1) * 4 + 1;
    case "nextNight":
      return (day + 1) * 4;
    case "secondNight":
      return (day + 2) * 4;
    case "thirdNight":
      return (day + 3) * 4;
    default:
      return null;
  }
}

export function resolveDefaultExpiryRule(
  roleObject,
  reminderName = "",
  reminderRoleId = "",
) {
  if (reminderRoleId === "executed") return "nextDawn";
  if (PERMANENT_REMINDER_ROLES.has(reminderRoleId)) return "";
  if (
    roleObject &&
    roleObject.reminderExpirations &&
    typeof roleObject.reminderExpirations === "object" &&
    roleObject.reminderExpirations[reminderName]
  ) {
    return roleObject.reminderExpirations[reminderName];
  }
  if (reminderName === "死亡") return "nextDawn";
  return "";
}

export function buildReminderExpiryMeta({
  roleObject = null,
  reminderName = "",
  reminderRoleId = "",
  currentPhaseIndex = 0,
  overrideRule = "auto",
}) {
  if (overrideRule === "none") return {};
  const rule =
    overrideRule && overrideRule !== "auto"
      ? overrideRule
      : resolveDefaultExpiryRule(roleObject, reminderName, reminderRoleId);
  if (!rule) return {};
  const expireAtPhase = computeExpirePhaseIndex(rule, currentPhaseIndex);
  if (!Number.isInteger(expireAtPhase)) return {};
  return {
    expireRule: rule,
    expireAtPhase,
  };
}

function roleDisplayName(state, getters, roleId) {
  if (roleId === "executed") return "常驻";
  if (roleId === "custom") return "自定义";
  if (roleId === "good" || roleId === "evil") return "阵营";
  const role =
    (state.roles && state.roles.get(roleId)) ||
    (state.otherTravelers && state.otherTravelers.get(roleId)) ||
    (state.fabled && state.fabled.get(roleId)) ||
    (getters && getters.rolesJSONbyId && getters.rolesJSONbyId.get(roleId));
  return (role && role.name) || roleId || "";
}

function seatDisplayLabel(player, index) {
  return `${index + 1}号位（${(player && player.name) || "空座位"}）`;
}

export function evaluatePhaseAdvanceAlerts({
  state,
  getters,
  nextPhaseIndex,
  prevMarkedPlayer = -1,
}) {
  if (
    !state ||
    state.session.isSpectator ||
    !state.session.isStorytelling ||
    state.session.isReview ||
    !state.grimoire.isAutoRemindersEnabled
  ) {
    return null;
  }

  const players = (state.players && state.players.players) || [];
  const nextPhase = normalizePhaseIndex(nextPhaseIndex) % 4;
  const phaseLabel =
    getters && typeof getters.phaseLabelByIndex === "function"
      ? getters.phaseLabelByIndex(nextPhaseIndex)
      : "";
  const items = [];
  const handledReminderKeys = new Set();

  // 1. 夜晚 -> 黎明：检查贴有「死亡」标记但尚未设为死亡的玩家
  if (nextPhase === 1) {
    players.forEach((player, seatIndex) => {
      if (!player || player.isDead || !Array.isArray(player.reminders)) return;
      player.reminders.forEach((reminder, reminderIndex) => {
        if (
          !reminder ||
          reminder.name !== "死亡" ||
          PERMANENT_REMINDER_ROLES.has(reminder.role)
        ) {
          return;
        }
        const key = `${seatIndex}:${reminderIndex}`;
        handledReminderKeys.add(key);
        const srcName = roleDisplayName(state, getters, reminder.role);
        items.push({
          id: `dawn-death-${seatIndex}-${reminderIndex}-${Date.now()}`,
          category: "phaseCheck",
          seatIndex,
          reminderIndex,
          reminderRole: reminder.role,
          reminderName: reminder.name,
          text: `${seatDisplayLabel(player, seatIndex)} 贴有「${srcName}·死亡」标记，但尚未标记死亡，请确认天亮死讯。`,
          actionType: "markDeadAndRemove",
          actionLabel: "设死并移除标记",
          secondaryActionType: "markDeadOnly",
          secondaryActionLabel: "仅标记死亡",
        });
      });
    });
  }

  // 2. 到期标记提醒
  players.forEach((player, seatIndex) => {
    if (!player || !Array.isArray(player.reminders)) return;
    player.reminders.forEach((reminder, reminderIndex) => {
      if (!reminder || reminder.role === "storytellerMessage") return;
      const key = `${seatIndex}:${reminderIndex}`;
      if (handledReminderKeys.has(key)) return;
      if (
        Number.isInteger(reminder.expireAtPhase) &&
        reminder.expireAtPhase <= nextPhaseIndex &&
        !reminder.expiryAcknowledged
      ) {
        const srcName = roleDisplayName(state, getters, reminder.role);
        const label = srcName
          ? `「${srcName}·${reminder.name}」`
          : `「${reminder.name}」`;
        items.push({
          id: `expired-${seatIndex}-${reminderIndex}-${reminder.role}-${reminder.name}`,
          category: "expired",
          seatIndex,
          reminderIndex,
          reminderRole: reminder.role,
          reminderName: reminder.name,
          text: `${seatDisplayLabel(player, seatIndex)} 上的 ${label} 已到结算时机，是否移除？`,
          actionType: "removeReminder",
          actionLabel: "移除标记",
        });
      }
    });
  });

  // 3. 白天 -> 黄昏 / 黄昏 -> 夜晚：断头台未处决检查
  if (nextPhase === 3 || nextPhase === 0) {
    const markedSeat =
      nextPhase === 3 ? state.session.markedPlayer : prevMarkedPlayer;
    if (Number.isInteger(markedSeat) && markedSeat >= 0 && players[markedSeat]) {
      const marked = players[markedSeat];
      const hasExecutedMarker =
        Array.isArray(marked.reminders) &&
        marked.reminders.some((rem) => rem && rem.role === "executed");
      if (!marked.isDead && !hasExecutedMarker) {
        items.push({
          id: `dusk-block-${markedSeat}-${nextPhaseIndex}`,
          category: "phaseCheck",
          seatIndex: markedSeat,
          text: `${seatDisplayLabel(marked, markedSeat)} 仍在断头台上，但尚未标记死亡或「已处决」，请确认是否需要结算处决。`,
          actionType: "executeMarked",
          actionLabel: "设死并贴已处决",
          secondaryActionType: "addExecutedOnly",
          secondaryActionLabel: "仅贴已处决",
        });
      }
    }
  }

  // 4. 黄昏 -> 夜晚：今日无人处决 / 特殊角色检查（涡流、镇长、僵怖等）
  if (nextPhase === 0 && nextPhaseIndex > 0) {
    const prevDayStart = nextPhaseIndex - 4;
    const historyEvents =
      (state.session.grimoireHistory && state.session.grimoireHistory.events) ||
      [];
    const hasExecutedReminder = players.some(
      (player) =>
        player &&
        Array.isArray(player.reminders) &&
        player.reminders.some(
          (rem) =>
            rem &&
            (rem.role === "executed" ||
              rem.name === "死于处决" ||
              rem.name === "死于今日"),
        ),
    );
    const hasDayDeathEvent = historyEvents.some(
      (ev) =>
        ev &&
        ev.type === "death" &&
        ev.phaseIndex >= prevDayStart + 2 &&
        ev.phaseIndex <= prevDayStart + 3,
    );
    const hasDayExecution = hasExecutedReminder || hasDayDeathEvent;
    const aliveCount = players.filter((p) => p && !p.isDead).length;

    if (!hasDayExecution) {
      const alertedRoles = new Set();
      players.forEach((player) => {
        if (!player || player.isDead || !player.role || !player.role.id) return;
        if (!player.role.noExecutionAlert) return;
        if (
          (player.role.id === "mayor" || player.role.name === "镇长") &&
          aliveCount > 3
        ) {
          return;
        }
        if (alertedRoles.has(player.role.id)) return;
        alertedRoles.add(player.role.id);
        items.push({
          id: `no-exec-${player.role.id}-${nextPhaseIndex}`,
          category: "phaseCheck",
          seatIndex: players.indexOf(player),
          text: player.role.noExecutionAlert,
          actionType: "info",
        });
      });
    }
  }

  if (!items.length) return null;
  return {
    title: `阶段切换提醒 · ${phaseLabel || "下一阶段"}`,
    subtitle: "仅作提醒，不会自动替你修改魔典；可按需一键处理或忽略。",
    items,
  };
}

export function evaluatePlayerDeathAlerts({
  state,
  playerIndex,
  previousAliveCount,
  previousAliveNonTravelerCount,
}) {
  if (
    !state ||
    state.session.isSpectator ||
    !state.session.isStorytelling ||
    state.session.isReview ||
    !state.grimoire.isAutoRemindersEnabled
  ) {
    return null;
  }

  const players = (state.players && state.players.players) || [];
  const deadPlayer = players[playerIndex];
  if (!deadPlayer || !deadPlayer.isDead) return null;

  const items = [];
  const deadRole = deadPlayer.role || {};

  // 1. 死亡触发能力提醒
  if (deadRole.onDeathAlert) {
    items.push({
      id: `death-trigger-${playerIndex}-${deadRole.id}`,
      category: "deathTrigger",
      seatIndex: playerIndex,
      text: `${seatDisplayLabel(deadPlayer, playerIndex)}（${deadRole.name || deadRole.id}）：${deadRole.onDeathAlert}`,
      actionType: "info",
    });
  }

  // 2. 该角色遗留的持续提醒标记（若场上仍有其他存活玩家持有同角色则不误报）
  const stillHasOtherOwner =
    !!deadRole.id &&
    players.some(
      (p, idx) =>
        idx !== playerIndex &&
        p &&
        !p.isDead &&
        p.role &&
        p.role.id === deadRole.id,
    );
  if (
    deadRole.id &&
    !PERMANENT_REMINDER_ROLES.has(deadRole.id) &&
    !stillHasOtherOwner
  ) {
    players.forEach((player, seatIndex) => {
      if (!player || !Array.isArray(player.reminders)) return;
      player.reminders.forEach((reminder, reminderIndex) => {
        if (
          !reminder ||
          reminder.role !== deadRole.id ||
          NON_LEGACY_REMINDER_NAMES.has(reminder.name)
        ) {
          return;
        }
        items.push({
          id: `death-legacy-${seatIndex}-${reminderIndex}-${reminder.role}-${reminder.name}`,
          category: "legacyReminder",
          seatIndex,
          reminderIndex,
          reminderRole: reminder.role,
          reminderName: reminder.name,
          text: `${deadRole.name || deadRole.id} 已死亡，${seatDisplayLabel(player, seatIndex)} 仍有「${reminder.name}」标记，是否移除？（若保留能力可忽略）`,
          actionType: "removeReminder",
          actionLabel: "移除标记",
        });
      });
    });
  }

  // 3. 存活人数阈值提醒
  const currentAliveCount = players.filter((p) => p && !p.isDead).length;
  const currentAliveNonTravelerCount = players.filter(
    (p) => p && !p.isDead && (!p.role || p.role.team !== "traveler"),
  ).length;
  const alertedRoles = new Set();
  players.forEach((player, seatIndex) => {
    if (!player || player.isDead || !player.role || !player.role.id) return;
    const threshold = player.role.aliveThresholdAlert;
    if (!threshold || !Number.isInteger(threshold.maxAlive)) return;
    if (alertedRoles.has(player.role.id)) return;
    const prevCount = threshold.nonTravelerOnly
      ? previousAliveNonTravelerCount
      : previousAliveCount;
    const currCount = threshold.nonTravelerOnly
      ? currentAliveNonTravelerCount
      : currentAliveCount;
    if (prevCount > threshold.maxAlive && currCount <= threshold.maxAlive) {
      alertedRoles.add(player.role.id);
      items.push({
        id: `threshold-${player.role.id}-${currCount}`,
        category: "threshold",
        seatIndex,
        text: threshold.message,
        actionType: "info",
      });
    }
  });

  if (!items.length) return null;
  return {
    title: `死亡联动提醒 · ${seatDisplayLabel(deadPlayer, playerIndex)}`,
    subtitle: "仅作提醒，若存在醉酒/中毒/亡骨魔保留能力等情况可直接忽略。",
    items,
  };
}

export function evaluateRoleChangeAlerts({
  state,
  playerIndex,
  oldRole,
  newRole,
}) {
  if (
    !state ||
    state.session.isSpectator ||
    !state.session.isStorytelling ||
    state.session.isReview ||
    !state.grimoire.isAutoRemindersEnabled
  ) {
    return null;
  }

  if (
    !oldRole ||
    !oldRole.id ||
    PERMANENT_REMINDER_ROLES.has(oldRole.id) ||
    (newRole && newRole.id === oldRole.id)
  ) {
    return null;
  }

  const players = (state.players && state.players.players) || [];
  // 若场上仍有其他存活玩家持有同一个旧角色，不提示遗留清理
  const stillHasOtherOwner = players.some(
    (p, idx) =>
      idx !== playerIndex && p && !p.isDead && p.role && p.role.id === oldRole.id,
  );
  if (stillHasOtherOwner) return null;

  const items = [];
  players.forEach((player, seatIndex) => {
    if (!player || !Array.isArray(player.reminders)) return;
    player.reminders.forEach((reminder, reminderIndex) => {
      if (
        !reminder ||
        reminder.role !== oldRole.id ||
        NON_LEGACY_REMINDER_NAMES.has(reminder.name)
      ) {
        return;
      }
      items.push({
        id: `rolechange-legacy-${seatIndex}-${reminderIndex}-${reminder.role}-${reminder.name}`,
        category: "legacyReminder",
        seatIndex,
        reminderIndex,
        reminderRole: reminder.role,
        reminderName: reminder.name,
        text: `原角色「${oldRole.name || oldRole.id}」已变更，${seatDisplayLabel(player, seatIndex)} 仍有「${reminder.name}」标记，是否移除？`,
        actionType: "removeReminder",
        actionLabel: "移除标记",
      });
    });
  });

  if (!items.length) return null;
  const target = players[playerIndex];
  return {
    title: `角色变更提醒 · ${seatDisplayLabel(target, playerIndex)}`,
    subtitle: "检测到原角色在场上留有提醒标记，请按需清理。",
    items,
  };
}
