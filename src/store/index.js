import Vue from "vue";
import Vuex from "vuex";
import persistence from "./persistence";
import socket from "./socket";
import grimoireHistoryPlugin from "./grimoire-history";
import players from "./modules/players";
import session from "./modules/session";
import editionJSON from "../editions.json";
import rolesJSON from "../roles.json";
import fabledJSON from "../fabled.json";
import jinxesJSON from "../hatred.json";
import {
  DEFAULT_PLAYER_AVATARS,
  playerGenderOrDefault,
} from "../playerAvatars";
import {
  DEFAULT_PHASE_BACKGROUNDS,
  PHASE_BACKGROUND_KEYS,
  normalizePhaseBackgrounds,
  phaseBackgroundsToArray,
} from "../phaseBackgrounds";

Vue.use(Vuex);

// helper functions
const isDesktopViewport = () =>
  typeof window !== "undefined" &&
  window.matchMedia &&
  window.matchMedia("(min-width: 768px)").matches;

const getRolesByEdition = (edition = editionJSON[0]) => {
  if (edition.id === "all") {
    return new Map(
      rolesJSON
        .sort((a, b) => b.team.localeCompare(a.team))
        .map((role) => [role.id, role]),
    );
  }
  return new Map(
    rolesJSON
      .filter((r) => r.edition === edition.id || edition.roles.includes(r.id))
      .sort((a, b) => b.team.localeCompare(a.team))
      .map((role) => [role.id, role]),
  );
};

const getTravelersNotInEdition = (edition = editionJSON[0]) => {
  return new Map(
    rolesJSON
      .filter(
        (r) =>
          r.team === "traveler" &&
          r.edition !== edition.id &&
          !edition.roles.includes(r.id),
      )
      .map((role) => [role.id, role]),
  );
};

const set =
  (key) =>
  ({ grimoire }, val) => {
    grimoire[key] = val;
  };

const toggle =
  (key) =>
  ({ grimoire }, val) => {
    if (val === true || val === false) {
      grimoire[key] = val;
    } else {
      grimoire[key] = !grimoire[key];
    }
  };

const PHASE_DAY = 2;
const phaseNames = ["夜晚", "黎明", "白天", "黄昏"];

const normalizePhaseIndex = (phaseIndex) => {
  const index = Number.parseInt(phaseIndex, 10);
  return Number.isFinite(index) && index > 0 ? index : 0;
};

const getPhaseInfo = (phaseIndex = 0) => {
  const index = normalizePhaseIndex(phaseIndex);
  const phase = index % phaseNames.length;
  const day = Math.floor(index / phaseNames.length) + 1;
  const isFirstNight = index === 0;
  return {
    index,
    day,
    phase,
    name: phaseNames[phase],
    isNight: phase === 0,
    isDay: phase === PHASE_DAY,
    isFirstNight,
    label: `第${day}天${phaseNames[phase]}${isFirstNight ? "(首夜)" : ""}`,
  };
};

const setPhaseIndex = (grimoire, phaseIndex) => {
  const index = normalizePhaseIndex(phaseIndex);
  const phase = getPhaseInfo(index);
  grimoire.phaseIndex = index;
  grimoire.isNight = phase.isNight;
};

const isAllowedPlayerAvatarUrl = (avatar, isImageOptIn = false) => {
  if (!avatar || typeof avatar !== "string") return false;
  if (avatar.startsWith("data:") || avatar.startsWith("blob:")) return true;
  try {
    const parsed = new URL(avatar, window.location.origin);
    if (parsed.origin === window.location.origin) return true;
    return isImageOptIn && ["http:", "https:"].includes(parsed.protocol);
  } catch (e) {
    return false;
  }
};

const defaultPlayerAvatarFor = (edition, gender, isImageOptIn = false) => {
  const playerGender = playerGenderOrDefault(gender);
  const scriptAvatar =
    edition &&
    edition.playerAvatars &&
    typeof edition.playerAvatars === "object"
      ? edition.playerAvatars[playerGender]
      : "";
  return isAllowedPlayerAvatarUrl(scriptAvatar, isImageOptIn)
    ? scriptAvatar
    : DEFAULT_PLAYER_AVATARS[playerGender];
};

const phaseBackgroundsFor = (edition, isImageOptIn = false) => {
  const scriptBackgrounds = Object.fromEntries(
    Object.entries(
      normalizePhaseBackgrounds(edition && edition.phaseBackgrounds),
    ).filter(([, background]) =>
      isAllowedPlayerAvatarUrl(background, isImageOptIn),
    ),
  );
  if (PHASE_BACKGROUND_KEYS.every((phase) => scriptBackgrounds[phase])) {
    return phaseBackgroundsToArray(scriptBackgrounds);
  }

  const scriptBackground = edition && edition.background;
  if (isAllowedPlayerAvatarUrl(scriptBackground, isImageOptIn)) {
    return PHASE_BACKGROUND_KEYS.map(() => scriptBackground);
  }

  return phaseBackgroundsToArray(DEFAULT_PHASE_BACKGROUNDS);
};

const clean = (id) => id.toLocaleLowerCase().replace(/[^a-z0-9]/g, "");

// global data maps
const editionJSONbyId = new Map(
  editionJSON.map((edition) => [edition.id, edition]),
);
const rolesJSONbyId = new Map(rolesJSON.map((role) => [role.id, role]));
const rolesJSONbyName = new Map(
  rolesJSON.filter((role) => role && role.name).map((role) => [role.name, role]),
);
const fabled = new Map(fabledJSON.map((role) => [role.id, role]));

// jinxes
let jinxes = {};
try {
  jinxes = new Map(
    jinxesJSON.map(({ id, hatred }) => [
      clean(id),
      new Map(hatred.map(({ id, reason }) => [clean(id), reason])),
    ]),
  );
} catch (e) {
  // Keep the app usable if optional jinx data cannot be parsed.
}

// base definition for custom roles
const customRole = {
  id: "",
  name: "",
  image: "",
  ability: "",
  edition: "custom",
  firstNight: 0,
  firstNightReminder: "",
  otherNight: 0,
  otherNightReminder: "",
  reminders: [],
  remindersGlobal: [],
  jinxes: [],
  setup: false,
  team: "townsfolk",
  isCustom: true,
  imageAlt: "",
  isDisguised: false,
  affectsEvilInfo: false,
};

export default new Vuex.Store({
  modules: {
    players,
    session,
  },
  state: {
    version: "3.2.3",
    grimoire: {
      phaseIndex: 0,
      isNight: true,
      isPublic: false,
      isMenuOpen: isDesktopViewport(),
      isStatic: false,
      isMuted: false,
      isImageOptIn: false,
      isForwardEvilInfo: false,
      isAutoRemindersEnabled: true,
      zoom: -2,
    },
    modals: {
      edition: false,
      fabled: false,
      gameState: false,
      nightOrder: false,
      reference: false,
      reminder: false,
      autoReminder: false,
      storytellerMessage: false,
      role: false,
      roles: false,
      voteHistory: false,
      reviewDetails: false,
      input: false,
    },
    edition: editionJSONbyId.get("tb"),
    selectedEditions: {
      tb: true,
      bmr: true,
      snv: true,
      exp: true,
      hdcs: true,
      syyl: true,
    },
    roles: getRolesByEdition(),
    otherTravelers: getTravelersNotInEdition(),
    fabled,
    jinxes,
    states: [],
    teamsNames: {
      townsfolk: "镇民",
      outsider: "外来者",
      minion: "爪牙",
      demon: "恶魔",
    },
    firstNight: [],
    otherNight: [],
    notifications: [],
    autoReminderAlert: {
      title: "",
      subtitle: "",
      items: [],
    },
    mobileRoleInfo: {
      role: null,
      placement: "bottom",
    },
  },
  getters: {
    /**
     * Return all custom roles, with default values and non-essential data stripped.
     * Role object keys will be replaced with a numerical index to conserve bandwidth.
     * @param roles
     * @returns {[]}
     */
    customRolesStripped: ({ roles }) => {
      const customRoles = [];
      const customKeys = Object.keys(customRole);
      const strippedProps = [
        "firstNightReminder",
        "otherNightReminder",
        "isCustom",
      ];
      roles.forEach((role) => {
        if (!role.isCustom) {
          customRoles.push({ id: role.id });
        } else {
          const strippedRole = {};
          for (let prop in role) {
            if (strippedProps.includes(prop)) {
              continue;
            }
            const value = role[prop];
            if (customKeys.includes(prop) && value !== customRole[prop]) {
              strippedRole[customKeys.indexOf(prop)] = value;
            }
          }
          customRoles.push(strippedRole);
        }
      });
      return customRoles;
    },
    rolesJSONbyId: () => rolesJSONbyId,
    rolesJSONbyName: () => rolesJSONbyName,
    phaseInfo: ({ grimoire }) => getPhaseInfo(grimoire.phaseIndex),
    phaseLabelByIndex: () => (phaseIndex) => getPhaseInfo(phaseIndex).label,
    phaseBackgrounds: ({ edition, grimoire }) =>
      phaseBackgroundsFor(edition, grimoire.isImageOptIn),
    defaultPlayerAvatar: ({ edition, grimoire, session }) =>
      defaultPlayerAvatarFor(
        edition,
        session.playerGender,
        grimoire.isImageOptIn,
      ),
    defaultPlayerAvatarForGender:
      ({ edition, grimoire }) =>
      (gender) =>
        defaultPlayerAvatarFor(edition, gender, grimoire.isImageOptIn),
  },
  actions: {
    refreshDefaultPlayerAvatar(
      { commit, getters, state },
      { updateSeat = true } = {},
    ) {
      if (state.session.playerAvatarSource === "uploaded") return;
      const avatar = getters.defaultPlayerAvatar;
      commit("session/setPlayerAvatarSource", "default");
      commit("session/updatePlayerAvatar", avatar);

      if (
        !updateSeat ||
        !state.session.isSpectator ||
        state.session.claimedSeat < 0
      ) {
        return;
      }

      const player = state.players.players[state.session.claimedSeat];
      if (!player || player.id !== state.session.playerId) return;
      commit("players/update", {
        player,
        property: "image",
        value: avatar,
      });
      commit("session/claimSeat", state.session.claimedSeat);
    },
    resetRoomState({ commit, state }, { clearPlayers = true } = {}) {
      commit("session/claimSeat", -1);
      commit("session/setSessionId", "");
      commit("session/setSpectator", false);
      commit("session/setStorytellerName", "");
      commit("session/setStorytellerOnline", false);
      commit("session/setStId", "");
      commit("session/setIsHostAllowed", null);
      commit("session/setIsJoinAllowed", null);
      commit("session/setPendingJoinPassword", "");
      commit("session/setRoomPassword", "");
      commit("session/setHostTakeoverCode", "");
      commit("session/setClosingRoom", false);
      commit("session/setLeavingRoom", false);
      commit("session/setReconnecting", false);
      commit("session/clearVoteHistory", []);
      commit("session/endStorytelling");
      commit("session/setClearInfoVersion", 0);
      commit("session/setOnlinePlayerIds", []);
      commit("session/setPendingDeliveries", []);
      commit("session/setDeliveryNoticeHidden", false);
      commit("session/setActiveReplyQuota", { playerId: "", remaining: 0 });
      commit("session/setSelfReplyQuota", 0);
      commit("session/setActiveMessagePlayerId", "");
      commit("session/setPlayerVotes", 1);
      commit("session/setSecretVote", false);
      commit("session/setIsReview", false);
      commit("session/setBootlegger", "");
      commit("session/stopTimer");
      commit("clearAutoReminderAlert");
      commit("setPhaseIndex", 0);

      if (state.session.nomination) {
        commit("session/nomination");
      }
      commit("session/clearNominationMarks");

      commit("session/setIsRole", {
        role: "wraith",
        property: "active",
        value: false,
      });
      commit("session/setIsRole", {
        role: "wraith",
        property: "using",
        value: false,
        st: true,
      });

      commit("players/setFabled", {
        fabled: [],
        emptyFabled: true,
      });
      if (clearPlayers) {
        commit("players/clear", true);
      }
    },
    restoreHostSnapshot({ commit, state, getters }, snapshot) {
      if (!snapshot || typeof snapshot !== "object") return;
      if (snapshot.isUseOldOrder) {
        commit("session/setUseOldOrder", snapshot.isUseOldOrder);
      }
      if (snapshot.isUseOldRole) {
        commit("session/setUseOldRole", snapshot.isUseOldRole);
      }
      if (Array.isArray(snapshot.customRoles) && snapshot.customRoles.length) {
        commit("setCustomRoles", snapshot.customRoles);
      }
      if (snapshot.edition && snapshot.edition.id) {
        commit("setEdition", snapshot.edition);
      }
      if (Array.isArray(snapshot.states)) {
        commit("setStates", snapshot.states);
      }
      if (snapshot.teamsNames && typeof snapshot.teamsNames === "object") {
        commit("setTeamsNames", snapshot.teamsNames);
      }
      if (Array.isArray(snapshot.firstNight)) {
        commit("setFirstNight", snapshot.firstNight);
      }
      if (Array.isArray(snapshot.otherNight)) {
        commit("setOtherNight", snapshot.otherNight);
      }
      if (Array.isArray(snapshot.players)) {
        const resolveRole = (roleId) =>
          (roleId &&
            (state.roles.get(roleId) || getters.rolesJSONbyId.get(roleId))) ||
          {};
        commit(
          "players/set",
          snapshot.players.map((player) => ({
            ...player,
            role: resolveRole(
              typeof player.role === "string"
                ? player.role
                : player.role && player.role.id,
            ),
          })),
        );
      }
      if (Array.isArray(snapshot.bluffs)) {
        commit("players/setBluff");
        snapshot.bluffs.forEach((roleId, index) => {
          commit("players/setBluff", {
            index,
            role:
              (roleId &&
                (state.roles.get(roleId) ||
                  getters.rolesJSONbyId.get(roleId))) ||
              {},
          });
        });
      }
      if (Array.isArray(snapshot.fabled)) {
        commit("players/setFabled", {
          fabled: snapshot.fabled,
          emptyFabled: !snapshot.fabled.length,
        });
      }
      if (snapshot.phaseIndex !== undefined) {
        commit("setPhaseIndex", snapshot.phaseIndex);
      }
      commit("session/setStorytelling", !!snapshot.isStorytelling);
      commit("session/setIsReview", !!snapshot.isReview);
      if (Array.isArray(snapshot.initialRoleIds)) {
        commit("session/setInitialRoleIds", snapshot.initialRoleIds);
      }
      if (snapshot.clearInfoVersion !== undefined) {
        commit("session/setClearInfoVersion", snapshot.clearInfoVersion);
      }
      if (snapshot.nominationMarks) {
        commit("session/setNominationMarks", snapshot.nominationMarks);
      }
      if (Array.isArray(snapshot.voteHistory)) {
        commit("session/setVoteHistory", {
          voteHistory: snapshot.voteHistory,
          voteSelected: snapshot.voteSelected || [],
        });
      }
      if (snapshot.votingSpeed !== undefined) {
        commit("session/setVotingSpeed", snapshot.votingSpeed);
      }
      if (snapshot.isVoteHistoryAllowed !== undefined) {
        commit("session/setVoteHistoryAllowed", snapshot.isVoteHistoryAllowed);
      }
      if (snapshot.isSecretVote !== undefined) {
        commit("session/setSecretVote", snapshot.isSecretVote);
      }
      if (snapshot.markedPlayer !== undefined) {
        commit("session/setMarkedPlayer", {
          val: snapshot.markedPlayer,
          force: true,
        });
      }
      if (snapshot.nomination) {
        commit("session/nomination", {
          nomination: snapshot.nomination,
          votes: snapshot.votes,
          votingSpeed: snapshot.votingSpeed,
          lockedVote: snapshot.lockedVote,
          isVoteInProgress: snapshot.isVoteInProgress,
          day: snapshot.nominationDay,
        });
      }
      if (snapshot.bootlegger !== undefined) {
        commit("session/setBootlegger", snapshot.bootlegger);
      }
      if (snapshot.timer !== undefined) {
        commit("session/stopTimer");
        commit("session/setTimer", snapshot.timer);
      }
      if (Array.isArray(snapshot.grimoireHistoryRecords)) {
        commit("session/setGrimoireHistoryRecords", {
          records: snapshot.grimoireHistoryRecords,
          activeId: snapshot.activeGrimoireHistoryId || "",
        });
      }
    },
  },
  mutations: {
    setZoom: set("zoom"),
    toggleMuted: toggle("isMuted"),
    toggleMenu: toggle("isMenuOpen"),
    setMenuOpen({ grimoire }, isOpen) {
      grimoire.isMenuOpen = isOpen;
    },
    toggleStatic: toggle("isStatic"),
    setPhaseIndex({ grimoire }, phaseIndex) {
      setPhaseIndex(grimoire, phaseIndex);
    },
    nextPhase({ grimoire, session }) {
      if (session.isReview) return;
      setPhaseIndex(grimoire, normalizePhaseIndex(grimoire.phaseIndex) + 1);
    },
    previousPhase({ grimoire, session }) {
      if (session.isReview) return;
      setPhaseIndex(grimoire, normalizePhaseIndex(grimoire.phaseIndex) - 1);
    },
    toggleNight({ grimoire }, val) {
      const nextIsNight =
        val === true || val === false ? val : !grimoire.isNight;
      const currentIndex = normalizePhaseIndex(grimoire.phaseIndex);
      if (nextIsNight) {
        const nightIndex =
          currentIndex % phaseNames.length === 0
            ? currentIndex
            : (Math.floor(currentIndex / phaseNames.length) + 1) *
              phaseNames.length;
        setPhaseIndex(grimoire, nightIndex);
      } else {
        const dayIndex =
          currentIndex % phaseNames.length === 0
            ? currentIndex + 1
            : currentIndex;
        setPhaseIndex(grimoire, dayIndex);
      }
    },
    toggleGrimoire: toggle("isPublic"),
    setImageOptIn: set("isImageOptIn"),
    toggleImageOptIn: toggle("isImageOptIn"),
    toggleForwardEvilInfo: toggle("isForwardEvilInfo"),
    toggleAutoReminders: toggle("isAutoRemindersEnabled"),
    openAutoReminderAlert(state, payload = {}) {
      const items = Array.isArray(payload.items) ? payload.items : [];
      if (!items.length) return;
      state.autoReminderAlert = {
        title: String(payload.title || "说书人自动提醒"),
        subtitle: String(payload.subtitle || ""),
        items,
      };
      for (let modal in state.modals) {
        state.modals[modal] = modal === "autoReminder";
      }
    },
    dismissAutoReminderItem(state, itemId) {
      const remaining = (state.autoReminderAlert.items || []).filter(
        (item) => item && item.id !== itemId,
      );
      state.autoReminderAlert = {
        ...state.autoReminderAlert,
        items: remaining,
      };
      if (!remaining.length) {
        state.modals.autoReminder = false;
      }
    },
    clearAutoReminderAlert(state) {
      state.autoReminderAlert = {
        title: "",
        subtitle: "",
        items: [],
      };
      state.modals.autoReminder = false;
    },
    addNotification(state, notification) {
      state.notifications.push(notification);
      if (state.notifications.length > 2) {
        state.notifications.splice(0, state.notifications.length - 2);
      }
    },
    removeNotification(state, id) {
      state.notifications = state.notifications.filter(
        (notification) => notification.id !== id,
      );
    },
    showMobileRoleInfo(state, payload) {
      const role = payload && payload.role ? payload.role : payload;
      const placement =
        payload && payload.placement ? payload.placement : "bottom";
      state.mobileRoleInfo.role = role || null;
      state.mobileRoleInfo.placement = placement;
    },
    hideMobileRoleInfo(state) {
      state.mobileRoleInfo.role = null;
    },
    toggleModal(state, name) {
      const { modals } = state;
      state.mobileRoleInfo.role = null;
      state.mobileRoleInfo.placement = "bottom";
      if (modals.input) this.state.session.isTyping = false;
      if (name) {
        modals[name] = !modals[name];
      }
      for (let modal in modals) {
        if (modal === name) continue;
        modals[modal] = false;
      }
    },
    /**
     * Store custom roles
     * @param state
     * @param roles Array of role IDs or full role definitions
     */
    setCustomRoles(state, roles) {
      const oldRoles = Object.keys(state.session.isUseOldRole).filter(
        (key) => state.session.isUseOldRole[key] === true,
      );
      roles = roles.map((role) => {
        return oldRoles.includes(role.id)
          ? { ...role, id: role.id + "old1" }
          : role; // use role if not ticked, add old1 if ticked
      });
      const processedRoles = roles
        // replace numerical role object keys with matching key names
        .map((role) => {
          if (role[0]) {
            const customKeys = Object.keys(customRole);
            const mappedRole = {};
            for (let prop in role) {
              if (customKeys[prop]) {
                mappedRole[customKeys[prop]] = role[prop];
              }
            }
            return mappedRole;
          } else {
            return role;
          }
        })
        // clean up role.id
        .map((role) => {
          role.id = clean(role.id);
          return role;
        })
        // map existing roles to base definition or pre-populate custom roles to ensure all properties
        .map((role) => {
          const existing =
            rolesJSONbyId.get(role.id) || state.roles.get(role.id);
          if (existing) {
            const extraFlags = {};
            if (role.isDisguised && !existing.isDisguised) {
              extraFlags.isDisguised = true;
            }
            if (role.affectsEvilInfo && !existing.affectsEvilInfo) {
              extraFlags.affectsEvilInfo = true;
            }
            if (role.reminderExpirations && !existing.reminderExpirations) {
              extraFlags.reminderExpirations = role.reminderExpirations;
            }
            if (role.onDeathAlert && !existing.onDeathAlert) {
              extraFlags.onDeathAlert = role.onDeathAlert;
            }
            if (role.aliveThresholdAlert && !existing.aliveThresholdAlert) {
              extraFlags.aliveThresholdAlert = role.aliveThresholdAlert;
            }
            if (role.noExecutionAlert && !existing.noExecutionAlert) {
              extraFlags.noExecutionAlert = role.noExecutionAlert;
            }
            return Object.keys(extraFlags).length
              ? { ...existing, ...extraFlags }
              : existing;
          }
          const officialByName = role.name
            ? rolesJSONbyName.get(role.name)
            : null;
          const inheritedAutoRules = {};
          if (officialByName) {
            if (officialByName.reminderExpirations && !role.reminderExpirations) {
              inheritedAutoRules.reminderExpirations =
                officialByName.reminderExpirations;
            }
            if (officialByName.onDeathAlert && !role.onDeathAlert) {
              inheritedAutoRules.onDeathAlert = officialByName.onDeathAlert;
            }
            if (
              officialByName.aliveThresholdAlert &&
              !role.aliveThresholdAlert
            ) {
              inheritedAutoRules.aliveThresholdAlert =
                officialByName.aliveThresholdAlert;
            }
            if (officialByName.noExecutionAlert && !role.noExecutionAlert) {
              inheritedAutoRules.noExecutionAlert =
                officialByName.noExecutionAlert;
            }
          }
          return Object.assign({}, customRole, inheritedAutoRules, role);
        })
        // default empty icons and placeholders, clean up firstNight / otherNight
        .map((role) => {
          if (rolesJSONbyId.get(role.id)) return role;
          role.imageAlt =
            role.imageAlt ||
            // map team to generic icon
            {
              townsfolk: "good",
              outsider: "outsider",
              minion: "minion",
              demon: "evil",
              fabled: /^bootlegger\d+$/.test(role.id) ? "bootlegger" : "fabled", // 直接使用私货商人图标
              loric: /^bootlegger\d+$/.test(role.id) ? "bootlegger" : "loric",
            }[role.team] ||
            "custom";
          role.firstNight = Math.abs(role.firstNight);
          role.otherNight = Math.abs(role.otherNight);
          return role;
        })
        // filter out roles that don't match an existing role and also don't have name/ability/team
        .filter((role) => role.name && role.ability && role.team)
        // sort by team
        .sort((a, b) => b.team.localeCompare(a.team));
      // convert to Map without Fabled
      state.roles = new Map(
        processedRoles
          .filter((role) => role.team !== "fabled" && role.team !== "loric")
          .map((role) => {
            if (role.team === "traveller") role.team = "traveler";
            return role;
          })
          .map((role) => [role.id, role]),
      );
      // update Fabled to include custom Fabled from this script
      state.fabled = new Map([
        ...processedRoles
          .filter((r) => r.team === "fabled" || r.team === "loric")
          .map((r) => [r.id, r]),
        ...fabledJSON.map((role) => [role.id, role]),
      ]);
      // update extraTravelers map to only show travelers not in this script
      state.otherTravelers = new Map(
        rolesJSON
          .filter(
            (r) => r.team === "traveler" && !roles.some((i) => i.id === r.id),
          )
          .map((role) => [role.id, role]),
      );
    },
    setSelectedEditions(state, selectedEditions) {
      state.selectedEditions = { ...selectedEditions };
      if (state.edition.id === "all") this.commit("setEdition", state.edition);
    },
    setStates(state, states) {
      state.states = states;
    },
    setTeamsNames(state, names) {
      state.teamsNames = names;
    },
    setFirstNight(state, firstNight) {
      state.firstNight = firstNight;
      this.commit("players/setFirstNight", firstNight);
    },
    setOtherNight(state, otherNight) {
      state.otherNight = otherNight;
      this.commit("players/setOtherNight", otherNight);
    },
    setEdition(state, edition) {
      if (editionJSONbyId.has(edition.id)) {
        state.edition = editionJSONbyId.get(edition.id);
        state.roles = getRolesByEdition(state.edition);
        if (state.edition.id === "all") {
          //只加载勾选了的剧本
          state.roles = new Map(
            Array.from(state.roles.entries()).filter((role) => {
              const value = role[1]; //value of the role
              return state.selectedEditions[value.edition];
            }),
          );
        }
        state.otherTravelers = getTravelersNotInEdition(state.edition);
        const fabled = Array.from(state.fabled.values()).filter((role) => {
          return role.edition === edition.id;
        });
        if (!state.session.isSpectator)
          this.commit("players/setFabled", { fabled });
      } else {
        state.edition = edition;
        if (edition.id === "custom" && edition.imageSource !== "server") {
          state.grimoire.isImageOptIn = false;
        }
      }
      // 为官方角色增加原顺序选项
      if (state.roles.get("professor")) {
        state.roles.get("professor").otherNight = state.session.isUseOldOrder
          .professor
          ? 79
          : 96;
      }
      if (state.roles.get("pithag")) {
        state.roles.get("pithag").otherNight = state.session.isUseOldOrder
          .pithag
          ? 37
          : 16;
      }
      state.modals.edition = false;
    },
  },
  plugins: [persistence, grimoireHistoryPlugin, socket],
});
