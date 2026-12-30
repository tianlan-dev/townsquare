const HOST_HEARTBEAT_INTERVAL = 5 * 60 * 1000;
const PLAYER_HEARTBEAT_INTERVAL = 10 * 1000;
const PHASE_COUNT = 4;
const PHASE_NIGHT = 0;
const PHASE_DAWN = 1;
const RATE_LIMITED_MESSAGE = "操作过于频繁，请稍后再试。";

const phaseOf = (phaseIndex) => {
  const index = Number.parseInt(phaseIndex, 10);
  return Number.isFinite(index) && index > 0 ? index % PHASE_COUNT : 0;
};

class LiveSession {
  constructor(store) {
    this._wss = `${window.location.protocol === "https:" ? "wss" : "ws"}://${
      window.location.host
    }/ws/`;
    this._socket = null;
    this._isSpectator = true;
    this._isAlive = true;
    this._gamestate = [];
    this._publishedDeathStates = [];
    this._pendingDeathUpdates = new Set();
    this._store = store;
    this._lastSentPhaseIndex = this._store.state.grimoire.phaseIndex;
    this._pingInterval = 15 * 1000; // 15 seconds between pings
    this._pingTimer = null;
    this._authTimer = null;
    this._livenessTimer = null;
    this._lastLivenessCheckAt = 0;
    this._isAuthenticated = false;
    this._isJoinValidated = false;
    this._lastStateRequestAt = 0;
    this._handledDeliveryIds = new Set();
    this._pendingBatches = [];
    this._snapshotTimer = null;
    this._hostHeartbeatTimer = null;
    this._passwordTimer = null;
    this._pendingJoinHasPassword = false;
    this._sendInterval = 1.5 * 1000; // 1.5 seconds between unsent message cycles
    this._sendTimer = null;
    this._reconnectTimer = null;
    this._closeShouldReset = new WeakMap();
    this._players = {}; // map of players connected to a session
    this._pings = {}; // map of player IDs to ping
    this._lastRateLimitedAlertAt = 0;
    // reconnect to previous session
    if (this._store.state.session.sessionId) {
      this.connect(this._store.state.session.sessionId);
    }
  }

  /**
   * Open a new session for the passed channel.
   * @param channel
   * @private
   */
  _open(channel) {
    this.disconnect(false);
    this._socket = new WebSocket(
      this._wss +
        channel +
        "/" +
        this._store.state.session.playerId +
        (!this._isSpectator ? "/host" : ""),
    );
    if (this._socket === null) {
      this._store.commit("session/setReconnecting", true);
      this._reconnectTimer = setTimeout(() => this.connect(channel), 3 * 1000);
      return;
    }
    this._socket.addEventListener("message", this._handleMessage.bind(this));
    this._socket.onopen = this._onOpen.bind(this);
    const socket = this._socket;
    this._socket.onclose = (err) => {
      const shouldReset = this._closeShouldReset.get(socket) === true;
      this._closeShouldReset.delete(socket);
      const isCurrentSocket = this._socket === socket;
      if (isCurrentSocket) {
        this._socket = null;
        this._isAuthenticated = false;
        clearTimeout(this._pingTimer);
        this._pingTimer = null;
        clearTimeout(this._authTimer);
        this._authTimer = null;
        clearTimeout(this._livenessTimer);
        this._livenessTimer = null;
        clearTimeout(this._snapshotTimer);
        this._snapshotTimer = null;
        this._stopHostHeartbeat();
      }
      if (err.code !== 1000) {
        if (err.code === 1008) {
          this._store.commit("session/setReconnecting", false);
          restoreStoredSession(this._store, this._store.$liveLobby, {
            notify: true,
          });
          return;
        }
        // connection interrupted, reconnect after 3 seconds
        this._store.commit("session/setReconnecting", true);
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(
          () => this.connect(channel),
          3 * 1000,
        );
      } else if (shouldReset) {
        this._store.dispatch("resetRoomState");

        if (err.reason) {
          this.showInputModal({
            inputType: "alert",
            inputModal: "text",
            inputData: {
              name: [err.reason],
            },
          }).catch(() => {
            return null;
          });
        }
      }
    };
  }

  /**
   * Send a message through the socket.
   * @param command
   * @param params
   * @private
   */
  _send(command, params, feedback = false) {
    if (
      this._socket &&
      this._socket.readyState === 1 &&
      (this._isAuthenticated || command === "sessionAuth")
    ) {
      this._socket.send(JSON.stringify([command, params, feedback]));
    }
  }

  /**
   * Send a message directly to a single playerId, if provided.
   * Otherwise broadcast it.
   * @param playerId player ID or "host", optional
   * @param command
   * @param params
   * @private
   */
  _sendDirect(playerId, command, params, feedback = false) {
    if (playerId) {
      this._send("direct", { [playerId]: [command, params] }, feedback);
    } else {
      this._send(command, params, feedback);
    }
  }

  _sendReliableDirect(playerId, command, params, kind) {
    if (!playerId) return;
    this._send("direct", {
      [playerId]: [
        command,
        params,
        {
          reliable: true,
          kind,
          clearInfoVersion: this._store.state.session.clearInfoVersion,
        },
      ],
    });
  }

  _trackDeliveryBatch(targetIds = [], label = "", kind = "") {
    if (this._isSpectator) return;
    const hostId = this._store.state.session.playerId;
    const uniqueTargets = [
      ...new Set(targetIds.filter((id) => id && id !== hostId)),
    ];
    if (!uniqueTargets.length) return;
    const batchLabel = label || "信息";
    const existing = this._pendingBatches.find(
      (batch) => batch.kind === kind && batch.label === batchLabel,
    );
    if (existing) {
      uniqueTargets.forEach((id) => existing.targets.add(id));
      existing.total = existing.targets.size;
    } else {
      this._pendingBatches.push({
        targets: new Set(uniqueTargets),
        total: uniqueTargets.length,
        label: batchLabel,
        kind,
      });
    }
    this._store.commit("session/setDeliveryNoticeHidden", false);
  }

  _handleDeliveryStatus({ pending = [] } = {}) {
    if (this._isSpectator) return;
    const normalizedPending = Array.isArray(pending) ? pending : [];
    this._store.commit("session/setPendingDeliveries", normalizedPending);
    if (!this._pendingBatches.length) return;
    const pendingKindsByPlayer = new Map();
    normalizedPending.forEach((item) => {
      if (!item || !item.playerId) return;
      pendingKindsByPlayer.set(item.playerId, new Set(item.kinds || []));
    });
    const remaining = [];
    const completed = [];
    this._pendingBatches.forEach((batch) => {
      const hasUnacked = Array.from(batch.targets).some((id) => {
        const kinds = pendingKindsByPlayer.get(id);
        if (!kinds) return false;
        return !batch.kind || kinds.has(batch.kind);
      });
      if (hasUnacked) remaining.push(batch);
      else completed.push(batch);
    });
    this._pendingBatches = remaining;
    completed.forEach(({ label, total }) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this._store.commit("addNotification", {
        id,
        text: `${label}已全部送达（${total}/${total}）`,
      });
      setTimeout(() => this._store.commit("removeNotification", id), 3000);
    });
  }

  _handleDeliver({ deliveryId, command, params, clearInfoVersion } = {}) {
    if (!this._isSpectator || !deliveryId || !command) return;
    if (!this._handledDeliveryIds.has(deliveryId)) {
      this._syncClearInfoVersion(clearInfoVersion);
      this._dispatchCommand(command, params);
      this._handledDeliveryIds.add(deliveryId);
      if (this._handledDeliveryIds.size > 500) {
        const oldest = this._handledDeliveryIds.values().next().value;
        this._handledDeliveryIds.delete(oldest);
      }
    }
    this._send("deliveryAck", [deliveryId]);
  }

  /**
   * Request some server side information.
   * @param playerId player ID or "host"
   * @param command
   * @param params
   * @private
   */
  _request(command, playerId, params, feedback = false) {
    this._send("request", { [command]: [playerId, params] }, feedback);
  }

  /**
   * Upload a file to the server (stored).
   * Currently only supports images for avatar pictures
   * @param playerId player ID or "host"
   * @param command
   * @param params
   * @private
   */
  _uploadFile(command, playerId, params, feedback = false) {
    if (playerId) {
      this._send("uploadFile", { [command]: [playerId, params] }, feedback);
    }
  }

  /**
   * Open event handler for socket.
   * @private
   */
  _onOpen() {
    const socket = this._socket;
    this._isAuthenticated = false;
    clearTimeout(this._authTimer);
    this._send("sessionAuth", {
      playerSecret: this._store.state.session.playerSecret,
    });
    this._authTimer = setTimeout(() => {
      if (this._socket !== socket || this._isAuthenticated) return;
      this._store.commit("session/setReconnecting", true);
      socket.close(4000, "Auth timeout");
    }, 10000);
  }

  async _handleSessionAuthResult(result = {}) {
    clearTimeout(this._authTimer);
    this._authTimer = null;
    if (!result.ok) {
      if (result.reason === "rateLimited") {
        const socket = this._socket;
        this._store.commit("session/setReconnecting", true);
        if (socket && socket.readyState <= 1) {
          socket.close(4001, "Rate limited");
        }
        return;
      }
      if (result.reason === "roomMissing") {
        this.disconnect(false);
        this._store.dispatch("resetRoomState");
        await this.showInputModal({
          inputType: "alert",
          inputModal: "text",
          inputData: {
            name: ["房间已被解散或清理，请重新创建或加入房间。"],
          },
        }).catch(() => {
          return null;
        });
        return;
      }
      if (result.reason === "binding") {
        this.disconnect(false);
        restoreStoredSession(this._store, this._store.$liveLobby, {
          notify: true,
        });
        return;
      }
      this.disconnect(false);
      this._store.commit("session/setPlayerId", "");
      this._store.commit("session/setPlayerSecret", "");
      this._store.dispatch("resetRoomState");
      await this.showInputModal({
        inputType: "alert",
        inputModal: "text",
        inputData: {
          name: ["身份验证失败，请重新进入房间。"],
        },
      }).catch(() => {
        return null;
      });
      return;
    }

    this._isAuthenticated = true;
    this._store.commit("session/setReconnecting", false);
    if (!this._isSpectator && result.hostTakeoverCode) {
      this._store.commit("session/setHostTakeoverCode", result.hostTakeoverCode);
    }
    const storedAvatar = this._store.state.session.playerAvatar;
    if (
      this._store.state.session.playerAvatarSource === "uploaded" &&
      typeof storedAvatar === "string" &&
      storedAvatar.startsWith("data:image/")
    ) {
      this.uploadAvatar(storedAvatar, { silent: true });
    }

    if (this._isSpectator) {
      if (
        this._store.state.session.isJoinAllowed === true &&
        this._store.state.session.isStorytellerOnline
      ) {
        this.requestLatestRoomState();
      } else {
        this.checkAllowJoin(true);
      }
    } else {
      this.checkAllowHost();
    }
    this._ping();
  }

  /**
   * Send a ping message with player ID and ST flag.
   * @private
   */
  _ping() {
    this._handlePing();
    this._send("ping", [
      this._isSpectator
        ? this._store.state.session.playerId
        : Object.keys(this._players).length,
      "latency",
    ]);
    clearTimeout(this._pingTimer);
    this._pingTimer = setTimeout(this._ping.bind(this), this._pingInterval);
    // if (this._store.state.session.sessionId &&
    //   !this._isAlive && !this._store.state.session.isReconnecting
    // ) {
    //   this._isAlive = true;
    //   this.connect(this._store.state.session.sessionId);
    // }
    // this._isAlive = false;
  }

  _hostInfo() {
    const { session } = this._store.state;
    return {
      name: session.playerName,
      storytellerAvatar:
        session.playerAvatarSource === "uploaded" ? session.playerAvatar : "",
      playerCount: this._store.state.players.players.length,
      isStorytelling: session.isStorytelling,
      hasPassword: !!session.roomPassword,
    };
  }

  _isDeathUpdateHiddenPhase() {
    return phaseOf(this._store.state.grimoire.phaseIndex) === PHASE_NIGHT;
  }

  _ensurePublishedDeathStates() {
    const players = this._store.state.players.players;
    if (this._publishedDeathStates.length > players.length) {
      this._publishedDeathStates.length = players.length;
    }
    players.forEach((player, index) => {
      if (this._publishedDeathStates[index] === undefined) {
        this._publishedDeathStates[index] = !!player.isDead;
      }
    });
  }

  _publishCurrentDeathStates() {
    this._publishedDeathStates = this._store.state.players.players.map(
      (player) => !!player.isDead,
    );
    this._pendingDeathUpdates.clear();
  }

  _publishedDeathStateFor(player, index) {
    const publishedValue = this._publishedDeathStates[index];
    return publishedValue === undefined ? !!player.isDead : publishedValue;
  }

  _deferDeathUpdate(index) {
    this._ensurePublishedDeathStates();
    if (index >= 0) {
      this._pendingDeathUpdates.add(index);
    }
  }

  _publishDeathUpdate(index, value) {
    if (index < 0) return;
    this._publishedDeathStates[index] = !!value;
    this._pendingDeathUpdates.delete(index);
    this._send("player", {
      index,
      property: "isDead",
      value,
    });
  }

  _publishAllDeathStates() {
    if (this._isSpectator) return;
    const players = this._store.state.players.players;
    this._publishedDeathStates = players.map((player) => !!player.isDead);
    this._pendingDeathUpdates.clear();
    players.forEach((player, index) => {
      this._send("player", {
        index,
        property: "isDead",
        value: !!player.isDead,
      });
    });
  }

  sendHostHeartbeat() {
    if (this._isSpectator) return;
    this._send("hostHeartbeat", this._hostInfo());
  }

  _startHostHeartbeat() {
    if (this._isSpectator) return;
    this._stopHostHeartbeat();
    this.sendHostHeartbeat();
    this._hostHeartbeatTimer = setInterval(() => {
      this.sendHostHeartbeat();
    }, HOST_HEARTBEAT_INTERVAL);
  }

  _stopHostHeartbeat() {
    clearInterval(this._hostHeartbeatTimer);
    this._hostHeartbeatTimer = null;
  }

  /**
   * Handle an incoming socket message.
   * @param data
   * @private
   */
  _handleMessage({ data }) {
    let command, params;
    try {
      [command, params] = JSON.parse(data);
    } catch (err) {
      return;
    }
    this._dispatchCommand(command, params);
  }

  _dispatchCommand(command, params) {
    switch (command) {
      case "deliver":
        this._handleDeliver(params);
        break;
      case "onlinePlayers":
        if (!this._isSpectator && Array.isArray(params)) {
          this._store.commit("session/setOnlinePlayerIds", params);
        }
        break;
      case "deliveryStatus":
        this._handleDeliveryStatus(params);
        break;
      case "aliveAck":
        clearTimeout(this._livenessTimer);
        this._livenessTimer = null;
        break;
      case "alertPopup":
        this._alertPopup(params);
        break;
      case "presenceNotice":
        this._handlePresenceNotice(params);
        break;
      case "sessionAuthResult":
        this._handleSessionAuthResult(params);
        break;
      case "rateLimited":
        this._handleRateLimited();
        break;
      case "allowHost":
        this._handleAllowHost(params);
        break;
      case "allowJoin":
        this._handleAllowJoin(params);
        break;
      case "roomInfoRequest":
        this.sendHostHeartbeat();
        break;
      case "passwordCheck":
        this._handlePasswordCheck(params);
        break;
      case "passwordResult":
        this._handlePasswordResult(params);
        break;
      case "joinCheck":
        this._handleJoinCheck(params);
        break;
      case "joinResult":
        this._handleJoinResult(params);
        break;
      case "getGamestate":
        this.sendGamestate(params);
        break;
      case "getStId":
        this.sendStId(params);
        break;
      case "edition":
        this._updateEdition(params);
        break;
      case "states":
        this._updateStates(params);
        break;
      case "teamsNames":
        this._updateTeamsNames(params);
        break;
      case "firstNight":
        this._updateFirstNight(params);
        break;
      case "otherNight":
        this._updateOtherNight(params);
        break;
      case "fabled":
        this._updateFabled(params);
        break;
      case "syncPlayersStatus":
        this._handleSyncPlayerStatus(params);
        break;
      case "gs":
        this._updateGamestate(params);
        break;
      case "stId":
        this._updateStId(params);
        break;
      case "storytellerName":
        this._updateStorytellerName(params);
        break;
      case "storytellerOnline":
        this._updateStorytellerOnline(params);
        break;
      case "roomClosed":
        this._handleRoomClosed(params);
        break;
      case "heartbeatRejected":
      case "playerInvalid":
        this._handlePlayerInvalid(params);
        break;
      case "player":
        this._updatePlayer(params);
        break;
      case "bluff":
        this._updateBluff(params);
        break;
      case "grimoire":
        this._updateGrimoire(params);
        break;
      case "storytellerMessage":
        this._handleStorytellerMessage(params);
        break;
      case "replyQuotaState":
        this._handleReplyQuotaState(params);
        break;
      case "replyQuotaUpdate":
        this._handleReplyQuotaUpdate(params);
        break;
      case "playerMessage":
        this._handlePlayerMessage(params);
        break;
      case "playerMessageAccepted":
        this._handlePlayerMessageAccepted(params);
        break;
      case "playerMessageRejected":
        this._handlePlayerMessageRejected(params);
        break;
      case "reviewDetailsFingerprint":
        this._handleReviewDetailsFingerprint(params);
        break;
      case "reviewDetails":
        this._updateReviewDetails(params);
        break;
      case "requestReviewDetails":
        if (!this._isSpectator) this._handleRequestReviewDetails(params);
        break;
      case "clearPlayerInfo":
        this._clearPlayerInfo(params);
        break;
      case "claim":
        this._updateSeat(params);
        break;
      case "claimRejected":
        this._handleClaimRejected(params);
        break;
      case "leaveSeat":
        this._updateLeaveSeat();
        break;
      case "ping":
        this._handlePing(params);
        break;
      case "pong":
        this._handlePong(params);
        break;
      case "nomination": {
        if (!this._isSpectator) return;
        const isPayloadObject =
          params && !Array.isArray(params) && typeof params === "object";
        const nominationPayload = isPayloadObject ? params.nomination : params;
        const nominationDay = isPayloadObject ? params.day : null;
        const isRecordedNomination = isPayloadObject && params.recorded;
        if (!nominationPayload && isRecordedNomination) {
          if (Array.isArray(params.voteHistory)) {
            this._store.commit("session/setVoteHistory", {
              voteHistory: params.voteHistory,
              voteSelected: params.voteSelected,
            });
          } else {
            // create vote history record
            this._store.commit(
              "session/addHistory",
              this._store.state.players.players,
            );
            this._store.commit("session/addVoteSelected", {
              selected: false,
              players: this._store.state.players.players,
              save: true,
            });
          }
        }
        this._store.commit("session/nomination", {
          nomination: nominationPayload,
          day: nominationDay,
        });
        break;
      }
      case "swap":
        if (!this._isSpectator) return;
        this._store.commit("players/swap", params);
        this._syncClaimedSeat();
        break;
      case "move":
        if (!this._isSpectator) return;
        this._store.commit("players/move", params);
        this._syncClaimedSeat();
        break;
      case "remove":
        if (!this._isSpectator) return;
        this._store.commit("players/remove", params);
        this._syncClaimedSeat();
        break;
      case "marked":
        if (!this._isSpectator) return;
        this._store.commit("session/setMarkedPlayer", params);
        break;
      case "isNight":
        if (!this._isSpectator) return;
        this._store.commit("toggleNight", params);
        if (this._store.state.grimoire.isNight) {
          this._store.commit("session/setMarkedPlayer", -1);
        }
        break;
      case "phaseIndex":
        if (!this._isSpectator) return;
        this._store.commit("setPhaseIndex", params);
        if (this._store.state.grimoire.isNight) {
          this._store.commit("session/setMarkedPlayer", -1);
        }
        break;
      case "isVoteHistoryAllowed":
        if (!this._isSpectator) return;
        this._store.commit("session/setVoteHistoryAllowed", params);
        break;
      case "votingSpeed":
        if (!this._isSpectator) return;
        this._store.commit("session/setVotingSpeed", params);
        break;
      case "clearVoteHistory":
        if (!this._isSpectator) return;
        this._store.commit("session/clearVoteHistory");
        break;
      case "nominationMarks":
        if (!this._isSpectator) return;
        this._store.commit("session/setNominationMarks", params);
        break;
      case "isVoteInProgress":
        if (!this._isSpectator) return;
        this._store.commit("session/setVoteInProgress", params);
        break;
      case "voteReadyState":
        this._updateVoteReadyState(params);
        break;
      case "voteReady":
        if (!this._isSpectator) {
          this._store.commit("session/voteReady", params);
        }
        break;
      case "voteReadyDismissed":
        if (!this._isSpectator) {
          this._store.commit("session/voteReadyDismissed", params);
        }
        break;
      case "vote":
        this._handleVote(params);
        break;
      case "votes":
        this._handleVotes(params);
        break;
      case "lock":
        this._handleLock(params);
        break;
      case "bye":
        this._handleBye(params);
        break;
      case "pronouns":
        this._updatePlayerPronouns(params);
        break;
      case "isRole":
        this._updateIsRole(params);
        break;
      case "usingRole":
        this._updateUsingRole(params);
        break;
      case "setTimer":
        this._handleSetTimer(params);
        break;
      case "startTimer":
        this._handleStartTimer(params);
        break;
      case "stopTimer":
        this._handleStopTimer(params);
        break;
      case "avatarReceived":
        this._avatarReceived(params);
        break;
      case "avatarRejected":
        this._avatarRejected(params);
        break;
      case "useDefaultAvatar":
        this._useDefaultAvatar();
        break;
      case "secretVote":
        this._handleSecretVote(params);
        break;
      case "bootlegger":
        this._handleSetBootlegger(params);
        break;
      case "useOldOrder":
        this._handleSetUseOldOrder(params);
        break;
      case "useOldRole":
        this._handleSetUseOldRole(params);
        break;
      case "isReview":
        this._handleSetIsReview(params);
        break;
    }
  }

  /**
   * Connect to a new live session, either as host or spectator.
   * Set a unique playerId if there isn't one yet.
   * @param channel
   */
  async connect(channel) {
    if (!Number(channel) || Number(channel) < 1 || Number(channel) > 999999) {
      this.disconnect();
      this._store.commit("session/setSessionId", "");
      await this._alertPopup("无效的房间号！");
      return;
    }
    if (
      !this._store.state.session.playerId ||
      !this._store.state.session.playerSecret
    ) {
      this.disconnect();
      this._store.commit("session/setSessionId", "");
      if (this._store.state.session.playerId) {
        this._store.commit("session/setPlayerId", "");
        this._store.commit("session/setPlayerSecret", "");
        await this._alertPopup("账户身份已过期，请重新进入房间。");
      } else {
        await this._alertPopup("请先输入昵称后再进入房间！");
      }
      return;
    }
    this._pings = {};
    this._store.commit("session/setPlayerCount", 0);
    this._store.commit("session/setPing", 0);
    this._isSpectator = this._store.state.session.isSpectator;
    this._open(channel);
  }

  /**
   * Close the current session, if any.
   */
  disconnect(shouldReset = true) {
    this._pings = {};
    this._store.commit("session/setPlayerCount", 0);
    this._store.commit("session/setPing", 0);
    this._store.commit("session/setReconnecting", false);
    this._stopHostHeartbeat();
    clearTimeout(this._pingTimer);
    this._pingTimer = null;
    clearTimeout(this._authTimer);
    this._authTimer = null;
    clearTimeout(this._livenessTimer);
    this._livenessTimer = null;
    clearTimeout(this._snapshotTimer);
    this._snapshotTimer = null;
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._store.state.session.joinTimeout);
    clearTimeout(this._store.state.session.hostTimeout);
    clearTimeout(this._passwordTimer);
    this._passwordTimer = null;
    if (this._socket) {
      if (this._isSpectator && this._store.state.session.isLeavingRoom) {
        this._send("presenceLeave", {
          name: this._store.state.session.playerName,
        });
        this._sendDirect("host", "bye", this._store.state.session.playerId);
      } else if (this._store.state.session.isClosingRoom) {
        this._send("closeRoom");
      }
      this._closeShouldReset.set(this._socket, shouldReset);
      this._socket.close(1000);
      this._socket = null;
    }
    this._isAuthenticated = false;
    if (shouldReset) {
      this._isJoinValidated = false;
      this._lastStateRequestAt = 0;
      this._handledDeliveryIds.clear();
      this._pendingBatches = [];
    }
    if (this._store.state.session.isClosingRoom) {
      this._store.commit("session/setClosingRoom", false);
    }
    if (this._store.state.session.isLeavingRoom) {
      this._store.commit("session/setLeavingRoom", false);
    }
    this._pendingJoinHasPassword = false;
  }

  /**
   * Alert any messages from the server
   */
  async _alertPopup(text) {
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [text],
      },
    }).catch(() => {
      return null;
    });
    return;
  }

  _handlePresenceNotice({ action, name } = {}) {
    if (this._isSpectator) return;
    const playerName = String(name || "玩家").trim() || "玩家";
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (action === "join") {
      this._store.commit("addNotification", {
        id,
        text: `${playerName}加入房间`,
      });
    } else if (action === "leave") {
      this._store.commit("addNotification", {
        id,
        text: `${playerName}退出房间`,
      });
    } else {
      return;
    }
    setTimeout(() => this._store.commit("removeNotification", id), 2200);
  }

  async showInputModal({ inputType, inputModal, inputData }) {
    return new Promise((resolve, reject) => {
      this._store.commit("session/setInputResolver", resolve);
      this._store.commit("session/setInputRejecter", reject);

      this._store.commit("session/setInputType", inputType);
      this._store.commit("session/setInputModal", inputModal);
      this._store.commit("session/setInputData", inputData);

      this._store.commit("toggleModal", "input");
    });
  }

  async _handleRateLimited() {
    const timestamp = Date.now();
    if (timestamp - this._lastRateLimitedAlertAt < 10 * 1000) return;
    this._lastRateLimitedAlertAt = timestamp;
    await this._alertPopup(RATE_LIMITED_MESSAGE);
  }

  async _showStorytellerOfflineModal() {
    const action = await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: ["说书人暂时离开，稍后再试。"],
        actionLabel: "离开房间",
        action: "leaveRoom",
      },
    }).catch(() => {
      return null;
    });
    if (action === "leaveRoom") {
      this._store.commit("session/setLeavingRoom", true);
      this._store.dispatch("resetRoomState");
    }
  }

  /**
   * Send request to server to check if hosting channel is allowed (no existing hosts).
   */
  async checkAllowHost() {
    const socket = this._socket;
    clearTimeout(this._store.state.session.hostTimeout);
    this._request(
      "checkAllowHost",
      this._store.state.session.playerId,
      this._hostInfo(),
    );
    this._store.state.session.hostTimeout = setTimeout(() => {
      if (this._socket !== socket) return;
      if (this._store.state.session.isHostAllowed === null) {
        this._store.commit("session/setReconnecting", true);
        if (socket && socket.readyState <= 1) {
          socket.close(4002, "Host check timeout");
        }
      }
    }, 10000);
  }

  /**
   * @param allow indicator to if hosting the channel is allowed
   */
  async _handleAllowHost(allow) {
    clearTimeout(this._store.state.session.hostTimeout);
    this._store.state.session.hostTimeout = null;
    this._store.commit("session/setIsHostAllowed", allow ? allow : null);

    if (allow) {
      this._startHostHeartbeat();
      this.sendStId();
      this.sendGamestate();
      this.scheduleHostSnapshot(true);
    } else {
      await this.showInputModal({
        inputType: "alert",
        inputModal: "text",
        inputData: {
          name: [
            `房间"${this._store.state.session.sessionId}"已经存在说书人！`,
          ],
        },
      }).catch(() => {
        return null;
      });
      this._store.commit("session/setSessionId", "");
      this._store.commit("session/setSpectator", false);
    }
  }

  /**
   * Send request to server to check if joining the channel is allowed (has a host).
   */
  checkAllowJoin(force = false) {
    if (!force && this._store.state.session.isJoinAllowed === true) return;
    const socket = this._socket;
    clearTimeout(this._store.state.session.joinTimeout);
    this._request("checkAllowJoin", this._store.state.session.playerId);
    this._store.state.session.joinTimeout = setTimeout(() => {
      if (this._socket !== socket) return;
      if (this._store.state.session.isJoinAllowed === null) {
        this._store.commit("session/setReconnecting", true);
        if (socket && socket.readyState <= 1) {
          socket.close(4003, "Join check timeout");
        }
      }
    }, 8000);
  }

  /**
   * @param allow indicator to if joining the session is allowed
   */
  async _handleAllowJoin(allow) {
    if (this._store.state.session.isJoinAllowed === true) return;
    clearTimeout(this._store.state.session.joinTimeout);
    this._store.state.session.joinTimeout = null;
    const result =
      typeof allow === "object" && allow !== null
        ? allow
        : { allowed: !!allow, reason: allow ? "" : "missing" };
    this._store.commit(
      "session/setIsJoinAllowed",
      result.allowed ? true : null,
    );

    if (result.allowed) {
      this._pendingJoinHasPassword = !!result.hasPassword;
      this._store.commit("session/setStorytellerOnline", !!result.hostOnline);
      if (result.reason === "hostOffline") {
        await this._showStorytellerOfflineModal();
        return;
      }
      await this._requestJoinValidation(result.hasPassword);
    } else {
      if (result.reason === "hostOffline") {
        this._store.commit("session/setStorytellerOnline", false);
        await this._showStorytellerOfflineModal();
        return;
      }
      await this.showInputModal({
        inputType: "alert",
        inputModal: "text",
        inputData: {
          name: [
            result.reason === "hostOffline"
              ? "说书人暂时离开，稍后再试。"
              : `房间"${this._store.state.session.sessionId}"不存在！`,
          ],
        },
      }).catch(() => {
        return null;
      });
      this._store.commit("session/setSessionId", "");
      this._store.commit("session/setSpectator", false);
    }
  }

  async _requestJoinValidation(needsPassword) {
    const sessionId = this._store.state.session.sessionId;
    let password =
      this._store.state.session.pendingJoinPassword ||
      this._store.state.session.savedRoomPasswords[sessionId] ||
      "";
    if (needsPassword && !password) {
      const input = await this.showInputModal({
        inputType: "roomPassword",
        inputModal: "input",
        inputData: {
          name: ["请输入房间密码"],
          length: 1,
          placeholder: [""],
        },
      }).catch(() => {
        return null;
      });
      if (input === null) {
        this._store.commit("session/setSessionId", "");
        this._store.commit("session/setSpectator", false);
        return;
      }
      password = input[0] || "";
      this._store.commit("session/setPendingJoinPassword", password);
    }
    const socket = this._socket;
    this._sendDirect("host", "joinCheck", {
      playerId: this._store.state.session.playerId,
      password,
    });
    clearTimeout(this._passwordTimer);
    this._passwordTimer = setTimeout(async () => {
      if (this._socket !== socket) return;
      this._passwordTimer = null;
      this._store.commit("session/setStorytellerOnline", false);
      await this._showStorytellerOfflineModal();
    }, 10000);
  }

  _handlePasswordCheck(params = {}) {
    this._handleJoinCheck(params);
  }

  _handleJoinCheck(params = {}) {
    if (this._isSpectator) return;
    const playerId = params.playerId;
    if (!playerId) return;
    const roomPassword = this._store.state.session.roomPassword || "";
    this._sendDirect(playerId, "joinResult", {
      allowed: !roomPassword || params.password === roomPassword,
      reason:
        roomPassword && params.password !== roomPassword ? "password" : "",
    });
  }

  async _handlePasswordResult(params = {}) {
    await this._handleJoinResult(params);
  }

  async _handleJoinResult(params = {}) {
    if (!this._isSpectator) return;
    clearTimeout(this._passwordTimer);
    this._passwordTimer = null;
    if (params.allowed) {
      const sessionId = this._store.state.session.sessionId;
      const password = this._store.state.session.pendingJoinPassword;
      if (this._pendingJoinHasPassword && password) {
        this._store.commit("session/setSavedRoomPassword", {
          sessionId,
          password,
        });
      }
      this._joinAllowedRoom();
      return;
    }
    const failedSessionId = this._store.state.session.sessionId;
    this._resetPendingJoin();
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [
          params.reason === "password" ? "房间密码错误！" : "无法加入房间。",
        ],
      },
    }).catch(() => {
      return null;
    });
    this._store.commit("session/setPendingJoinPassword", "");
    if (params.reason === "password") {
      await this._retryPasswordJoin(failedSessionId);
      return;
    }
  }

  _joinAllowedRoom() {
    this._isJoinValidated = true;
    this._store.commit("session/setPendingJoinPassword", "");
    this.requestLatestRoomState(true);
  }

  requestLatestRoomState(force = false) {
    if (!this._isSpectator) return;
    if (!this._socket || this._socket.readyState !== 1) return;
    if (!this._store.state.session.sessionId) return;
    if (this._store.state.session.isJoinAllowed !== true) return;
    if (!this._store.state.session.isStorytellerOnline) return;
    const now = Date.now();
    if (!force && now - this._lastStateRequestAt < 1500) return;
    this._lastStateRequestAt = now;
    this._send("presenceJoin", {
      name: this._store.state.session.playerName,
    });
    this._sendDirect(
      "host",
      "getGamestate",
      this._store.state.session.playerId,
    );
    this._sendDirect("host", "getStId", this._store.state.session.playerId);
  }

  verifyConnectionOnResume() {
    const channel = this._store.state.session.sessionId;
    if (!channel) return;
    if (!this._socket || this._socket.readyState > 1) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
      this.connect(channel);
      return;
    }
    if (this._socket.readyState !== 1 || !this._isAuthenticated) return;
    const now = Date.now();
    if (now - this._lastLivenessCheckAt < 3000) return;
    this._lastLivenessCheckAt = now;
    const socket = this._socket;
    clearTimeout(this._livenessTimer);
    this._send("aliveCheck", now);
    this._livenessTimer = setTimeout(() => {
      if (this._socket !== socket) return;
      this._livenessTimer = null;
      this._store.commit("session/setReconnecting", true);
      if (socket && socket.readyState <= 1) {
        socket.close(4004, "Liveness timeout");
      }
    }, 2500);
  }

  refreshSpectatorSession() {
    if (!this._isSpectator) return;
    if (!this._store.state.session.sessionId) return;
    if (this._store.state.session.isStorytellerOnline) {
      this.requestLatestRoomState();
    } else {
      this.checkAllowJoin(true);
    }
  }

  _resetPendingJoin() {
    this._store.commit("players/clear", true);
    this._store.commit("session/setSessionId", "");
    this._store.commit("session/setSpectator", false);
    this._store.commit("session/setStorytellerName", "");
    this._store.commit("session/setStorytellerOnline", false);
    this._store.commit("session/setIsJoinAllowed", null);
    this._pendingJoinHasPassword = false;
  }

  async _retryPasswordJoin(sessionId) {
    if (!sessionId) return;
    const input = await this.showInputModal({
      inputType: "roomPassword",
      inputModal: "input",
      inputData: {
        name: ["请输入房间密码"],
        length: 1,
        placeholder: [""],
      },
    }).catch(() => {
      return null;
    });
    if (input === null) return;
    this._store.commit("session/setPendingJoinPassword", input[0] || "");
    this._store.commit("session/clearVoteHistory", []);
    this._store.commit("session/setSpectator", true);
    this._store.commit("toggleGrimoire", false);
    this._store.commit("session/setSessionId", sessionId);
  }

  async _handleRoomClosed(params = {}) {
    this.disconnect(false);
    this._store.dispatch("resetRoomState");
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [params.reason || "房间已被说书人解散。"],
      },
    }).catch(() => {
      return null;
    });
  }

  async _handlePlayerInvalid(params = {}) {
    this.disconnect(false);
    this._store.commit("session/setPlayerId", "");
    this._store.commit("session/setPlayerSecret", "");
    this._store.dispatch("resetRoomState");
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [params.reason || "账户不存在，请重新进入房间。"],
      },
    }).catch(() => {
      return null;
    });
  }

  _buildHostSnapshot(includeHistory = true) {
    const {
      edition,
      grimoire,
      states,
      teamsNames,
      firstNight,
      otherNight,
      session,
    } = this._store.state;
    const { players, bluffs, fabled } = this._store.state.players;
    const snapshot = {
      edition: edition.isOfficial ? { id: edition.id } : edition,
      ...(edition.isOfficial
        ? {}
        : { customRoles: this._store.getters.customRolesStripped }),
      states,
      teamsNames,
      firstNight,
      otherNight,
      players: players.map((player) => ({
        ...player,
        role: (player.role && player.role.id) || "",
      })),
      bluffs: bluffs.map((role) => (role && role.id) || ""),
      fabled,
      phaseIndex: grimoire.phaseIndex,
      isStorytelling: session.isStorytelling,
      isReview: session.isReview,
      initialRoleIds: session.initialRoleIds,
      clearInfoVersion: session.clearInfoVersion,
      nomination: session.nomination,
      nominationDay: session.nominationDay,
      nominationMarks: {
        nominatorsByDay: session.nominationNominatorsByDay,
        nomineesByDay: session.nominationNomineesByDay,
      },
      votes: Array.from(session.votes || []),
      lockedVote: session.lockedVote,
      votingSpeed: session.votingSpeed,
      isVoteInProgress: session.isVoteInProgress,
      isSecretVote: session.isSecretVote,
      isVoteHistoryAllowed: session.isVoteHistoryAllowed,
      markedPlayer: session.markedPlayer,
      voteHistory: (session.voteHistory || []).map((vote) => ({
        ...vote,
        timestamp:
          vote.timestamp instanceof Date
            ? vote.timestamp.toISOString()
            : vote.timestamp,
      })),
      voteSelected: session.voteSelected || [],
      bootlegger: session.bootlegger,
      timer: session.timer,
      isUseOldOrder: session.isUseOldOrder,
      isUseOldRole: session.isUseOldRole,
    };
    if (includeHistory) {
      snapshot.grimoireHistoryRecords = session.grimoireHistoryRecords || [];
      snapshot.activeGrimoireHistoryId = session.activeGrimoireHistoryId || "";
    }
    return snapshot;
  }

  sendHostSnapshot() {
    if (
      this._isSpectator ||
      !this._isAuthenticated ||
      !this._store.state.session.sessionId
    ) {
      return;
    }
    let snapshot = this._buildHostSnapshot(true);
    try {
      if (JSON.stringify(snapshot).length > 350000) {
        snapshot = this._buildHostSnapshot(false);
      }
      this._send("hostSnapshot", snapshot);
    } catch (e) {
      // Ignore snapshot serialization errors.
    }
  }

  scheduleHostSnapshot(immediate = false) {
    if (this._isSpectator || !this._store.state.session.sessionId) return;
    clearTimeout(this._snapshotTimer);
    if (immediate) {
      this._snapshotTimer = null;
      this.sendHostSnapshot();
      return;
    }
    this._snapshotTimer = setTimeout(() => {
      this._snapshotTimer = null;
      this.sendHostSnapshot();
    }, 1200);
  }

  /**
   * Publish the current gamestate.
   * Optional param to reduce traffic. (send only player data)
   * @param playerId
   * @param isLightweight
   */
  sendGamestate(playerId = "", isLightweight = false) {
    if (this._isSpectator) return;
    if (this._isDeathUpdateHiddenPhase()) {
      this._ensurePublishedDeathStates();
    } else {
      this._publishCurrentDeathStates();
    }
    this._gamestate = this._store.state.players.players.map(
      (player, index) => ({
        name: player.name,
        id: player.id,
        image: player.image,
        stReminders: this._store.state.session.isReview
          ? player.stReminders
          : [],
        isDead: this._publishedDeathStateFor(player, index),
        isVoteless: player.isVoteless,
        votes: player.votes,
        pronouns: player.pronouns,
        ...(player.role && player.role.team === "traveler"
          ? { roleId: player.role.id }
          : {}),
      }),
    );
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    if (isLightweight) {
      this._sendDirect(playerId, "gs", {
        gamestate: this._gamestate,
        isLightweight,
        clearInfoVersion,
      });
    } else {
      const { session, grimoire, states, teamsNames, firstNight, otherNight } =
        this._store.state;
      const { fabled } = this._store.state.players;
      this.sendEdition(playerId);
      const nominee = session.nomination
        ? this._store.state.players.players[session.nomination[1]]
        : null;
      const shouldHideSecretVotes =
        session.isSecretVote &&
        session.isVoteInProgress &&
        nominee &&
        nominee.role.team !== "traveler";
      const claimedSeat = playerId
        ? this._store.state.players.players.findIndex(
            (player) => player.id === playerId,
          )
        : -1;
      let votes = session.nomination
        ? Array.from(session.votes, (v) => v || 0)
        : []; // 闭眼投票过程中只发送各玩家自己的真实投票情况
      if (shouldHideSecretVotes && playerId === "") {
        votes = [];
      } else if (shouldHideSecretVotes && votes.length > 0) {
        const playerIndex = this._store.state.players.players.findIndex(
          (player) => player.id === playerId,
        );
        for (let i = 0; i < votes.length; i++) {
          // 如果不与playerIndex相同则调整至不投票状态，显示层会用问号盖住
          if (i !== playerIndex && votes[i]) votes[i] = false;
        }
      }
      this._sendDirect(playerId, "gs", {
        gamestate: this._gamestate,
        clearInfoVersion,
        phaseIndex: grimoire.phaseIndex,
        isNight: grimoire.isNight,
        storytellerName: session.playerName,
        storytellerAvatar:
          session.playerAvatarSource === "uploaded"
            ? session.playerAvatar
            : "",
        isStorytellerOnline: true,
        isVoteHistoryAllowed: session.isVoteHistoryAllowed,
        isSecretVote: session.isSecretVote,
        isUseOldOrder: session.isUseOldOrder,
        isUseOldRole: session.isUseOldRole,
        isStorytelling: session.isStorytelling,
        initialRoleIds: session.initialRoleIds,
        isReview: session.isReview,
        nomination: session.nomination,
        nominationDay: session.nominationDay,
        nominationMarks: {
          nominatorsByDay: session.nominationNominatorsByDay,
          nomineesByDay: session.nominationNomineesByDay,
        },
        votingSpeed: session.votingSpeed,
        lockedVote: session.lockedVote,
        isVoteInProgress: session.isVoteInProgress,
        voteReadyStatus: session.voteReadyStatus,
        voteReadyEligibleSeats: session.voteReadyEligibleSeats,
        voteReadySeats: session.voteReadySeats,
        voteReadyDismissedSeats: session.voteReadyDismissedSeats,
        markedPlayer: session.markedPlayer,
        timer: session.timer,
        isTimerRunning: session.isTimerRunning,
        voteHistory: session.voteHistory.map((vote) => ({
          ...vote,
          timestamp:
            vote.timestamp instanceof Date
              ? vote.timestamp.toISOString()
              : vote.timestamp,
        })),
        voteSelected: session.voteSelected,
        ...(playerId ? { claimedSeat } : {}),
        fabled,
        states,
        teamsNames,
        firstNight,
        otherNight,
        ...(session.nomination ? { votes } : {}),
      });
    }

    if (this._store.state.session.isReview) {
      this.distributeGrimoire(playerId ? { playerId } : { all: true });
      this.sendReviewDetails(playerId);
    }

    // 场内玩家更新（轻量同步仅同步玩家列表，无需逐人重复推送状态）
    if (!isLightweight) {
      this.sendReviewDetailsFingerprint(playerId);
      const playerIndex = !playerId
        ? -1
        : this._store.state.players.players.findIndex(
            (player) => player.id === playerId,
          );
      if (!playerId || playerIndex > -1) {
        const selectedPlayers = !playerId
          ? this._store.state.players.players.filter((player) => !!player.id)
          : [this._store.state.players.players[playerIndex]];

        selectedPlayers.forEach((player) => {
          this._sendDirect(player.id, "syncPlayersStatus", {
            isSecretVoteless: player.isSecretVoteless,
            isWraith: player.isWraith,
            isUsingWraith: player.isUsingWraith,
          });
        });
      }
    }
  }

  _voteHistoryPayload() {
    const { voteHistory, voteSelected } = this._store.state.session;
    return {
      voteHistory: voteHistory.map((vote) => ({
        ...vote,
        timestamp:
          vote.timestamp instanceof Date
            ? vote.timestamp.toISOString()
            : vote.timestamp,
      })),
      voteSelected,
    };
  }

  _syncClearInfoVersion(clearInfoVersion) {
    if (!this._isSpectator) return false;
    const version = Number(clearInfoVersion);
    if (!Number.isInteger(version) || version <= 0) return false;
    if (version > this._store.state.session.clearInfoVersion) {
      this._store.commit("players/clearKnownInfo");
      this._store.commit("session/setMarkedPlayer", -1);
      this._store.commit("session/setSelfReplyQuota", 0);
      this._store.commit("session/setClearInfoVersion", version);
      return true;
    }
    return false;
  }

  /**
   * Update the gamestate based on incoming data.
   * @param data
   * @private
   */
  _updateGamestate(data) {
    if (!this._isSpectator) return;
    const {
      gamestate,
      clearInfoVersion,
      isLightweight,
      phaseIndex,
      isNight,
      storytellerName,
      storytellerAvatar,
      isStorytellerOnline,
      isVoteHistoryAllowed,
      isSecretVote,
      isUseOldOrder,
      isUseOldRole,
      isStorytelling,
      initialRoleIds,
      isReview,
      nomination,
      nominationDay,
      nominationMarks,
      votingSpeed,
      votes,
      lockedVote,
      isVoteInProgress,
      voteReadyStatus,
      voteReadyEligibleSeats,
      voteReadySeats,
      voteReadyDismissedSeats,
      markedPlayer,
      timer,
      isTimerRunning,
      voteHistory,
      voteSelected,
      claimedSeat,
      fabled,
      states,
      teamsNames,
      firstNight,
      otherNight,
    } = data;
    this._syncClearInfoVersion(clearInfoVersion);
    const players = this._store.state.players.players;
    // adjust number of players
    if (players.length < gamestate.length) {
      for (let x = players.length; x < gamestate.length; x++) {
        this._store.commit("players/add", { name: gamestate[x].name });
      }
    } else if (players.length > gamestate.length) {
      for (let x = players.length; x > gamestate.length; x--) {
        this._store.commit("players/remove", x - 1);
      }
    }
    // update status for each player
    gamestate.forEach((state, x) => {
      const player = players[x];
      const { roleId } = state;
      // update relevant properties
      [
        "name",
        "id",
        "image",
        "stReminders",
        "isDead",
        "isSecretVoteless",
        "isVoteless",
        "pronouns",
        "votes",
      ].forEach((property) => {
        const value = state[property];
        if (player[property] !== value) {
          if (property === "isVoteless") {
            if (value || !player.isSecretVoteless)
              this._store.commit("players/update", { player, property, value });
          } else {
            this._store.commit("players/update", { player, property, value });
          }
        }
      });
      // roles are special, because of travelers
      if (roleId && player.role.id !== roleId) {
        const role =
          this._store.state.roles.get(roleId) ||
          this._store.getters.rolesJSONbyId.get(roleId);
        if (role) {
          this._store.commit("players/update", {
            player,
            property: "role",
            value: role,
          });
        }
      } else if (!roleId && player.role.team === "traveler") {
        this._store.commit("players/update", {
          player,
          property: "role",
          value: {},
        });
      }
    });
    if (!isLightweight) {
      if (storytellerName !== undefined) {
        this._store.commit("session/setStorytellerName", storytellerName);
      }
      if (isStorytellerOnline !== undefined) {
        this._store.commit("session/setStorytellerOnline", isStorytellerOnline);
      }
      if (phaseIndex !== undefined) {
        this._store.commit("setPhaseIndex", phaseIndex);
      } else {
        this._store.commit("toggleNight", !!isNight);
      }
      this._store.commit("session/setVoteHistoryAllowed", isVoteHistoryAllowed);
      this._store.commit("session/setSecretVote", isSecretVote);
      this._store.commit("session/setUseOldOrder", isUseOldOrder);
      this._store.commit("session/setUseOldRole", isUseOldRole);
      this._store.commit("session/setStorytelling", isStorytelling);
      this._store.commit("session/setInitialRoleIds", initialRoleIds);
      this._store.commit("session/setIsReview", isReview);
      const nominatedPlayer =
        Array.isArray(nomination) && nomination.length
          ? players[nomination[1]]
          : null;
      this._store.commit("session/nomination", {
        nomination,
        votes,
        votingSpeed,
        lockedVote,
        isVoteInProgress,
        day: nominationDay,
        nominatedPlayer,
      });
      if (voteReadyStatus !== undefined) {
        this._store.commit("session/setVoteReadyState", {
          status: voteReadyStatus,
          eligibleSeats: voteReadyEligibleSeats,
          readySeats: voteReadySeats,
          dismissedSeats: voteReadyDismissedSeats,
        });
      }
      if (nominationMarks !== undefined) {
        this._store.commit("session/setNominationMarks", nominationMarks);
      }
      this._store.commit("session/setMarkedPlayer", {
        val: markedPlayer,
        force: false,
      });
      if (voteHistory !== undefined) {
        this._store.commit("session/setVoteHistory", {
          voteHistory,
          voteSelected,
        });
      }
      if (timer !== undefined) {
        if (isTimerRunning) {
          this._store.commit("session/startTimer", timer);
        } else {
          this._store.commit("session/stopTimer");
          this._store.commit("session/setTimer", timer);
        }
      }
      this._store.commit("players/setFabled", {
        fabled,
        stName: storytellerName,
        stImage: storytellerAvatar,
      });
      this._store.commit("setStates", states);
      this._store.commit("setTeamsNames", teamsNames);
      this._store.commit("setFirstNight", firstNight);
      this._store.commit("setOtherNight", otherNight);
    }
    this._syncClaimedSeat(
      !isLightweight && claimedSeat !== undefined ? claimedSeat : undefined,
    );
    this._syncSelfReplyQuotaToken();
  }

  _syncClaimedSeat(explicitSeat = undefined) {
    if (!this._isSpectator) return;
    const players = this._store.state.players.players;
    const actualSeat =
      explicitSeat !== undefined
        ? explicitSeat
        : players.findIndex(
            (player) =>
              player && player.id === this._store.state.session.playerId,
          );
    if (this._store.state.session.claimedSeat !== actualSeat) {
      this._store.commit("session/setClaimedSeat", actualSeat);
    }
  }

  sendStId(playerId = "") {
    if (this._isSpectator) return;
    this._sendDirect(playerId, "stId", this._store.state.session.playerId);
  }

  _updateStId(data) {
    if (!this._isSpectator) return;
    // this._store.state.session.stId = data;
    this._store.commit("session/setStId", data);
  }

  sendStorytellerName() {
    if (this._isSpectator) return;
    this._send("storytellerName", this._store.state.session.playerName);
  }

  _updateStorytellerName(name) {
    if (!this._isSpectator) return;
    this._store.commit("session/setStorytellerName", name || "");
    this._store.commit("players/setStorytellerFabled", { name: name || "" });
  }

  _updateStorytellerOnline(isOnline) {
    if (!this._isSpectator) return;
    const wasOnline = this._store.state.session.isStorytellerOnline;
    this._store.commit("session/setStorytellerOnline", !!isOnline);
    if (
      isOnline &&
      !wasOnline &&
      !this._isJoinValidated &&
      this._store.state.session.sessionId &&
      this._store.state.session.isJoinAllowed === true
    ) {
      this._requestJoinValidation(this._pendingJoinHasPassword);
    }
  }

  /**
   * Publish an edition update. ST only
   * @param playerId
   */
  sendEdition(playerId = "") {
    if (this._isSpectator) return;
    const { edition } = this._store.state;
    let roles;
    if (!edition.isOfficial) {
      roles = this._store.getters.customRolesStripped;
    }
    this._sendDirect(playerId, "edition", {
      edition: edition.isOfficial ? { id: edition.id } : edition,
      ...(roles ? { roles } : {}),
    });
  }

  /**
   * Update edition and roles for custom editions.
   * @param edition
   * @param roles
   * @private
   */
  async _updateEdition({ edition, roles }) {
    if (!this._isSpectator) return;
    this._store.commit("setEdition", edition);
    if (roles) {
      this._store.commit("setCustomRoles", roles);
      if (this._store.state.roles.size !== roles.length) {
        const missing = [];
        roles.forEach(({ id }) => {
          if (!this._store.state.roles.get(id)) {
            missing.push(id);
          }
        });
        await this.showInputModal({
          inputType: "alert",
          inputModal: "text",
          inputData: {
            name: [
              `此剧本中有未收录的角色。` +
                `请先加载这些角色！` +
                `这些角色包含：${missing.join("，")}`,
            ],
          },
        }).catch(() => {
          return null;
        });
        this.disconnect();
        this._store.commit("toggleModal", "edition");
      }
    }
  }

  /**
   * Publish a states update. ST only
   * @param playerId
   */
  sendStates(playerId = "") {
    if (this._isSpectator) return;
    const { states } = this._store.state;
    this._sendDirect(playerId, "states", states);
  }

  /**
   * Update states for custom editions.
   * @param states
   * @private
   */
  _updateStates(states) {
    if (!this._isSpectator) return;
    this._store.commit("setStates", states);
  }

  /**
   * Publish a teams alias update. ST only
   * @param playerId
   */
  sendTeamsNames(playerId = "") {
    if (this._isSpectator) return;
    const { teamsNames } = this._store.state;
    this._sendDirect(playerId, "teamsNames", teamsNames);
  }

  /**
   * Update teamsNames for custom editions.
   * @param teamsNames
   * @private
   */
  _updateTeamsNames(teamsNames) {
    if (!this._isSpectator) return;
    this._store.commit("setTeamsNames", teamsNames);
  }

  /**
   * Publish a firstNight update. ST only
   * @param playerId
   */
  sendFirstNight(playerId = "") {
    if (this._isSpectator) return;
    const { firstNight } = this._store.state;
    this._sendDirect(playerId, "firstNight", firstNight);
  }

  /**
   * Update firstNight.
   * @param firstNight
   * @private
   */
  _updateFirstNight(firstNight) {
    if (!this._isSpectator) return;
    this._store.commit("setFirstNight", firstNight);
  }

  /**
   * Publish an otherNight update. ST only
   * @param playerId
   */
  sendOtherNight(playerId = "") {
    if (this._isSpectator) return;
    const { otherNight } = this._store.state;
    this._sendDirect(playerId, "otherNight", otherNight);
  }

  /**
   * Update otherNight.
   * @param otherNight
   * @private
   */
  _updateOtherNight(otherNight) {
    if (!this._isSpectator) return;
    this._store.commit("setOtherNight", otherNight);
  }

  /**
   * Publish a fabled update. ST only
   */
  sendFabled() {
    if (this._isSpectator) return;
    const { fabled } = this._store.state.players;
    this._send("fabled", fabled);
  }

  /**
   * Update fabled roles.
   * @param fabled
   * @private
   */
  _updateFabled(fabled) {
    if (!this._isSpectator) return;
    this._store.commit("players/setFabled", {
      fabled,
    });
  }

  /**
   * Publish a player update.
   * @param player
   * @param property
   * @param value
   */
  sendPlayer({ player, property, value }) {
    if (
      this._isSpectator ||
      property === "reminders" ||
      (property === "stReminders" && !this._store.state.session.isReview)
    )
      return;
    const index = this._store.state.players.players.indexOf(player);
    const staticProperties = ["isAllowRole"];
    if (property === "role") {
      if (
        this._store.state.session.isReview ||
        (value.team && value.team === "traveler")
      ) {
        // update local gamestate to remember this player as a traveler
        if (value.team && value.team === "traveler" && this._gamestate[index])
          this._gamestate[index].roleId = value.id;
        this._send("player", {
          index,
          property,
          value: value.id,
        });
        if (
          this._store.state.session.isReview &&
          value.team != "traveler" &&
          this._gamestate[index] &&
          this._gamestate[index].roleId
        )
          delete this._gamestate[index].roleId;
      } else if (this._gamestate[index] && this._gamestate[index].roleId) {
        // player was previously a traveler
        delete this._gamestate[index].roleId;
        this._send("player", { index, property, value: "" });
      }
    } else if (property === "isSecretVoteless") {
      this._sendDirect(player.id, "player", { index, property, value });
    } else if (property === "isWraith") {
      this._sendDirect(player.id, "isRole", {
        role: "wraith",
        property: "active",
        value,
      });
    } else if (property === "isUsingWraith") {
      this._sendDirect(player.id, "isRole", {
        role: "wraith",
        property: "using",
        value,
        st: true,
      });
    } else if (property === "isDead") {
      if (this._isDeathUpdateHiddenPhase()) {
        this._deferDeathUpdate(index);
      } else {
        this._publishDeathUpdate(index, value);
      }
    } else if (!staticProperties.includes(property)) {
      this._send("player", { index, property, value });
    }
  }

  /**
   * Update a player based on incoming data. Player only.
   * @param index
   * @param property
   * @param value
   * @private
   */
  _updatePlayer({ index, property, value, clearInfoVersion }) {
    if (!this._isSpectator) return;
    this._syncClearInfoVersion(clearInfoVersion);
    const player = this._store.state.players.players[index];
    if (!player) return;
    // special case where a player stops being a traveler
    if (property === "role") {
      if (!value && player.role.team === "traveler") {
        // reset to an unknown role
        this._store.commit("players/update", {
          player,
          property: "role",
          value: {},
        });
      } else {
        // load role, first from session, the global, then fail gracefully
        const role =
          this._store.state.roles.get(value) ||
          this._store.getters.rolesJSONbyId.get(value) ||
          {};
        this._store.commit("players/update", {
          player,
          property: "role",
          value: role,
        });
      }
    } else if (property === "isSecretVoteless") {
      // if (value === true) {
      this._store.commit("players/update", { player, property, value });
      // 如果是玩家则同时移除投票标记
      if (player.id === this._store.state.session.playerId && value) {
        this._store.commit("players/update", {
          player,
          property: "isVoteless",
          value,
        });
      }
      // }
    } else if (property === "isVoteless") {
      if (!player.isSecretVoteless || value)
        this._store.commit("players/update", { player, property, value });
    } else {
      // just update the player otherwise
      this._store.commit("players/update", { player, property, value });
      if (
        property === "name" &&
        player.id === this._store.state.session.playerId
      ) {
        this._store.commit("session/setPlayerName", value);
        this._send("presenceUpdate", { name: value });
      }
      if (property === "id") {
        this._syncClaimedSeat();
      }
    }
  }

  emptyPlayer({ id }) {
    if (id === "") return; //必须指定玩家
    this._sendDirect(id, "leaveSeat");
  }

  _updateLeaveSeat() {
    this._store.commit("session/setClaimedSeat", -1);
  }

  /**
   * Publish a player pronouns update
   * @param player
   * @param value
   * @param isFromSockets
   */
  sendPlayerPronouns({ player, value, isFromSockets }) {
    //send pronoun only for the seated player or storyteller
    //Do not re-send pronoun data for an update that was recieved from the sockets layer
    if (
      isFromSockets ||
      (this._isSpectator && this._store.state.session.playerId !== player.id)
    )
      return;
    const index = this._store.state.players.players.indexOf(player);
    this._send("pronouns", [index, value]);
  }

  /**
   * Update a pronouns based on incoming data.
   * @param index
   * @param value
   * @private
   */
  _updatePlayerPronouns([index, value]) {
    const player = this._store.state.players.players[index];

    this._store.commit("players/update", {
      player,
      property: "pronouns",
      value,
      isFromSockets: true,
    });
  }

  /**
   * Update a role using status, player only.
   * @param role role to be updated
   * @param property property in the role set to be
   * @param value value to be updated
   */
  setIsRole({ role, property, value, st }) {
    if (st === true) return;
    if (!this._isSpectator) return;
    if (property !== "using") return;
    if (!this._store.state.session.isRole[role]) return;
    this._sendDirect("host", "usingRole", {
      role,
      value,
      playerId: this._store.state.session.playerId,
    });
  }

  /**
   * Update a role status.
   * @param role role to be updated
   * @param property property in the role set to be updated
   * @param value value to be updated
   */
  _updateIsRole({ role, property, value, st }) {
    if (!this._isSpectator && property !== "using") return;
    if (this._isSpectator && property === "using" && !st) return;
    this._store.commit("session/setIsRole", { role, property, value, st });
  }

  /**
   * Update a role status.
   * @param role role to be updated
   * @param property property in the role set to be updated
   * @param value value to be updated
   */
  _updateUsingRole({ role, value, playerId }) {
    if (this._isSpectator) return;
    const index = this._store.state.players.players.findIndex(
      (player) => player.id === playerId,
    );
    if (index === -1) return;
    const player = this._store.state.players.players[index];
    if (role === "wraith") {
      if (player.isWraith) {
        this._store.commit("players/update", {
          player,
          property: "isUsingWraith",
          value,
        });
      } else {
        this._store.commit("players/update", {
          player,
          property: "isWraith",
          value: false,
        });
        this._store.commit("players/update", {
          player,
          property: "isUsingWraith",
          value: false,
        });
      }
    }
  }

  /**
   * Upload avatar image to the server and create a link.
   * @param image
   */
  uploadAvatar(image, { silent = false } = {}) {
    this._silentAvatarUpload = !!silent;
    this._uploadFile("uploadAvatar", this._store.state.session.playerId, image);
  }

  clearUploadedAvatar(playerId = this._store.state.session.playerId) {
    if (!playerId) return;
    this._uploadFile("deleteAvatar", playerId, "");
  }

  /**
   * Confirmation on receiving the uploaded image.
   * @param image
   */
  async _avatarReceived(link) {
    const playerId = this._store.state.session.playerId;
    const linkId = link.split(".")[0];
    if (playerId != linkId) return;

    this._store.commit("session/setPlayerAvatarSource", "uploaded");
    this._store.commit("session/updatePlayerAvatar", link);
    if (
      this._isSpectator &&
      this._store.state.session.claimedSeat > -1 &&
      this._store.state.players.players[this._store.state.session.claimedSeat]
    ) {
      this._store.commit("players/update", {
        player:
          this._store.state.players.players[
            this._store.state.session.claimedSeat
          ],
        property: "image",
        value: link,
      });
      this._store.commit(
        "session/claimSeat",
        this._store.state.session.claimedSeat,
      );
    }
    const isSilent = !!this._silentAvatarUpload;
    this._silentAvatarUpload = false;
    if (isSilent) return;
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: ["头像上传成功！"],
      },
    }).catch(() => {
      return null;
    });
    return;
  }

  async _avatarRejected(params = {}) {
    const isSilent = !!this._silentAvatarUpload;
    this._silentAvatarUpload = false;
    if (isSilent) return;
    const reason =
      (params && typeof params === "object" && params.reason) ||
      "头像上传失败，请重新尝试。";
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [`头像上传失败：${reason}`],
      },
    }).catch(() => null);
  }

  requestDefaultAvatar(player) {
    if (this._isSpectator) return;
    if (!player || !player.id || player.id === "host") return;
    this.clearUploadedAvatar(player.id);
    this._sendReliableDirect(player.id, "useDefaultAvatar", null, "avatar");
  }

  async _useDefaultAvatar() {
    if (!this._isSpectator) return;
    this.clearUploadedAvatar();
    this._store.commit("session/setPlayerAvatarSource", "default");
    await this._store.dispatch("refreshDefaultPlayerAvatar");
  }

  /**
   * Handle a ping message by another player / storyteller
   * @param playerIdOrCount
   * @param latency
   * @private
   */
  _handlePing([playerIdOrCount = 0, latency] = []) {
    const now = new Date().getTime();
    // if (!this._players.length) return;
    if (!this._isSpectator) {
      // store new player data
      if (playerIdOrCount) {
        this._players[playerIdOrCount] = now;
        const ping = parseInt(latency, 10);
        if (ping && ping > 0 && ping < 30 * 1000) {
          // ping to Players
          this._pings[playerIdOrCount] = ping;
          const pings = Object.values(this._pings);
          this._store.commit(
            "session/setPing",
            Math.round(pings.reduce((a, b) => a + b, 0) / pings.length),
          );
        }
      }
    } else if (latency) {
      // ping to ST
      this._store.commit("session/setPing", parseInt(latency, 10));
    }
    // update player count
    if (!this._isSpectator || playerIdOrCount) {
      this._store.commit(
        "session/setPlayerCount",
        this._isSpectator ? playerIdOrCount : Object.keys(this._players).length,
      );
    }
  }

  _handlePong() {
    this._isAlive = true;
  }

  /**
   * Handle a player leaving the sessions. ST only
   * @param playerId
   * @private
   */
  _handleBye(playerId) {
    if (this._isSpectator) return;
    delete this._players[playerId];
    this._store.commit(
      "session/setPlayerCount",
      Object.keys(this._players).length,
    );
  }

  /**
   * Claim a seat, needs to be confirmed by the Storyteller.
   * Seats already occupied can't be claimed.
   * @param seat either -1 to vacate or the index of the seat claimed
   */
  claimSeat(seat) {
    if (!this._isSpectator) return;
    if (!this._store.state.session.isStorytellerOnline) {
      this._syncClaimedSeat();
      return;
    }
    const players = this._store.state.players.players;
    const playerId = this._store.state.session.playerId;
    if (seat >= 0 && seat >= players.length) {
      this._handleClaimRejected({ seat, reason: "missing" });
      return;
    }
    if (seat >= 0 && players[seat].id && players[seat].id !== playerId) {
      this._handleClaimRejected({
        seat,
        reason: "occupied",
        occupantName: players[seat].name || "",
      });
      return;
    }
    if (
      players.length > seat &&
      (seat < 0 || !players[seat].id || players[seat].id === playerId)
    ) {
      this._sendDirect("host", "claim", [
        seat,
        playerId,
        this._store.state.session.playerName,
        this._store.state.session.playerAvatar,
      ]);
    }
  }

  async _handleClaimRejected({ seat = -1, reason = "occupied", occupantName = "" } = {}) {
    if (!this._isSpectator) return;
    this._syncClaimedSeat();
    const seatLabel =
      Number.isInteger(seat) && seat >= 0 ? `${seat + 1}号位` : "该座位";
    const message =
      reason === "missing"
        ? `占座失败，${seatLabel}已不存在，请重新选择空位。`
        : `占座失败，${seatLabel}已经被${
            occupantName ? `「${occupantName}」` : "其他玩家"
          }抢先占用了，请选择其他空位。`;
    await this.showInputModal({
      inputType: "alert",
      inputModal: "text",
      inputData: {
        name: [message],
      },
    }).catch(() => null);
  }

  /**
   * Update a player id associated with that seat.
   * @param index seat index or -1
   * @param value playerId to add / remove
   * @private
   */
  _updateSeat([index, value, name, image]) {
    // index is the seat number, value is the playerId, name is the playerName
    if (this._isSpectator) return;
    // const property = "id";
    const players = this._store.state.players.players;
    if (!Number.isInteger(index)) return;
    if (index >= players.length) {
      if (value) {
        this._sendDirect(value, "claimRejected", {
          seat: index,
          reason: "missing",
        });
      }
      return;
    }
    if (index >= 0 && players[index].id && players[index].id !== value) {
      if (value) {
        this._sendDirect(value, "claimRejected", {
          seat: index,
          reason: "occupied",
          occupantName: players[index].name || "",
        });
      }
      return;
    }
    // remove previous seat
    const oldIndex = players.findIndex(({ id }) => id === value);
    const existingSeatPlayer = oldIndex >= 0 ? players[oldIndex] : null;
    const isSameSeatRefresh = oldIndex >= 0 && oldIndex === index;
    const seatName =
      existingSeatPlayer && !(isSameSeatRefresh && name !== undefined)
        ? existingSeatPlayer.name
        : name;
    const seatImage =
      existingSeatPlayer && !(isSameSeatRefresh && image !== undefined)
        ? existingSeatPlayer.image
        : image;
    if (oldIndex >= 0 && oldIndex !== index) {
      this._store.commit("players/update", {
        player: players[oldIndex],
        property: "id",
        value: "",
      });
      this._store.commit("players/update", {
        player: players[oldIndex],
        property: "name",
        value: "",
      });
      this._store.commit("players/update", {
        player: players[oldIndex],
        property: "image",
        value: "",
      });
      if (players[oldIndex].isWraith === true) {
        this._store.commit("players/update", {
          player: players[oldIndex],
          property: "isWraith",
          value: false,
        });
      }
      if (players[oldIndex].isUsingWraith === true) {
        this._store.commit("players/update", {
          player: players[oldIndex],
          property: "isUsingWraith",
          value: false,
        });
      }
      if (players[oldIndex].isAllowRole === false) {
        this._store.commit("players/update", {
          player: players[oldIndex],
          property: "isAllowRole",
          value: true,
        });
      }
    }
    // add playerId to new seat
    if (index >= 0) {
      const player = players[index];
      if (!player) return;
      this._store.commit("players/update", {
        player,
        property: "image",
        value: seatImage,
      });
      this._store.commit("players/update", {
        player,
        property: "name",
        value: seatName,
      });
      this._store.commit("players/update", { player, property: "id", value });
    }
    // update player session list as if this was a ping
    this._handlePing([true, value, 0]);
  }

  /**
   * Distribute player roles to all seated players in a direct message.
   * This will be split server side so that each player only receives their own (sub)message.
   */
  distributeRoles() {
    if (this._isSpectator) return;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    const message = {};
    this._store.state.players.players.forEach((player, index) => {
      if (player.id && player.role) {
        message[player.id] = [
          "player",
          { index, property: "role", value: player.role.id, clearInfoVersion },
          { reliable: true, kind: "role", clearInfoVersion },
        ];
      }
    });
    const targetIds = Object.keys(message);
    if (targetIds.length) {
      this._trackDeliveryBatch(targetIds, "角色", "role");
      this._send("direct", message);
    }
  }

  distributeSeatRole({ index } = {}) {
    if (this._isSpectator) return;
    const player = this._store.state.players.players[index];
    if (!player || !player.id || !player.role || !player.role.id) return;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    this._trackDeliveryBatch([player.id], "角色", "role");
    this._sendReliableDirect(
      player.id,
      "player",
      { index, property: "role", value: player.role.id, clearInfoVersion },
      "role",
    );
  }

  /**
   * Distribute player types to all seated players in a direct message.
   * This will be split server side so that each player only receives their own (sub)message.
   */
  distributeTypes() {
    if (this._isSpectator) return;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    const message = {};
    this._store.state.players.players.forEach((player, index) => {
      if (player.id && player.role) {
        message[player.id] = [
          "player",
          {
            index,
            property: "role",
            value:
              player.role.team === "traveler"
                ? player.role.id
                : player.role.team + "s",
            clearInfoVersion,
          }, //角色类型图标均有s后缀
          { reliable: true, kind: "type", clearInfoVersion },
        ];
      }
    });
    const targetIds = Object.keys(message);
    if (targetIds.length) {
      this._trackDeliveryBatch(targetIds, "角色类型", "type");
      this._send("direct", message);
    }
  }

  _roleTypeValue(role = {}) {
    return role.team === "traveler" ? role.id : role.team + "s";
  }

  distributeSeatTypeInfo({ sourceIndex, targetSeat } = {}) {
    if (this._isSpectator) return;
    const source = this._store.state.players.players[sourceIndex];
    const targetIndex = Number(targetSeat) - 1;
    const target = this._store.state.players.players[targetIndex];
    if (!source || !source.role || !source.role.team) return;
    if (!target || !target.id || target.id === "host") return;

    this._trackDeliveryBatch([target.id], "阵营信息", "type");
    this._sendReliableDirect(
      target.id,
      "player",
      {
        index: sourceIndex,
        property: "role",
        value: this._roleTypeValue(source.role),
        clearInfoVersion: this._store.state.session.clearInfoVersion,
      },
      "type",
    );
  }

  /**
   * Distribute evil team type information without revealing specific roles.
   * @param mode "demonsToMinions", "minionsToDemons", or "both"
   */
  distributeEvilInfo({ mode } = {}) {
    if (this._isSpectator) return;
    if (!mode) return;

    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    const players = this._store.state.players.players;
    const deliveries = [];
    const targetIds = new Set();
    const collectTypeInfo = (
      recipientTeam,
      revealedTeam,
      { excludeRecipient = false } = {},
    ) => {
      const recipients = players
        .map((player, index) => ({ player, index }))
        .filter(
          ({ player }) =>
            player.id && player.role && player.role.team === recipientTeam,
        );
      const revealedPlayers = players
        .map((player, index) => ({ player, index }))
        .filter(
          ({ player }) =>
            player.role && player.role.team === revealedTeam,
        );
      if (!recipients.length || !revealedPlayers.length) return;

      recipients.forEach(({ player: recipient, index: recipientIndex }) => {
        revealedPlayers.forEach(({ index }) => {
          if (excludeRecipient && index === recipientIndex) return;
          targetIds.add(recipient.id);
          deliveries.push({
            recipientId: recipient.id,
            index,
            value: revealedTeam + "s",
          });
        });
      });
    };

    if (mode === "demonsToMinions" || mode === "both") {
      collectTypeInfo("minion", "demon");
      collectTypeInfo("minion", "minion", { excludeRecipient: true });
    }
    if (mode === "minionsToDemons" || mode === "both") {
      collectTypeInfo("demon", "minion");
    }
    if (!deliveries.length) return;

    this._trackDeliveryBatch(Array.from(targetIds), "阵营信息", "evilInfo");
    deliveries.forEach(({ recipientId, index, value }) => {
      this._sendReliableDirect(
        recipientId,
        "player",
        {
          index,
          property: "role",
          value,
          clearInfoVersion,
        },
        "evilInfo",
      );
    });
  }

  /**
   * Distribute bluffs to demon, lunatic, minion players.
   * This will be split server side so that each player only receives their own (sub)message.
   * @param all is the boolean indicator if sending bluffs to everyone
   * @param role is the role being sent a bluffs
   * @param seatNum is the seat number being sent a bluffs
   * @param playerId is the playerId being sent a bluffs, may or may not be seated.
   */
  distributeBluffs({ all, role, seatNum, playerId, trackBatch = true }) {
    if (this._isSpectator) return;
    if (!all && !seatNum && !playerId && !role) return;

    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    if (all) {
      this._send("bluff", this._store.state.players.bluffs);
      return;
    }
    if (playerId) {
      if (this._store.state.session.isReview) {
        this._sendDirect(playerId, "bluff", this._store.state.players.bluffs);
        return;
      }
      if (trackBatch) this._trackDeliveryBatch([playerId], "伪装身份", "bluff");
      this._sendReliableDirect(
        playerId,
        "bluff",
        this._store.state.players.bluffs,
        "bluff",
      );
      return;
    }
    if (seatNum) {
      const targetPlayer = this._store.state.players.players[seatNum - 1];
      playerId = targetPlayer && targetPlayer.id;
      if (!playerId) return;
      if (trackBatch) this._trackDeliveryBatch([playerId], "伪装身份", "bluff");
      this._sendReliableDirect(
        playerId,
        "bluff",
        this._store.state.players.bluffs,
        "bluff",
      );
      return;
    }

    let team;
    switch (role) {
      case "demon":
      case "lunatic":
      case "demonAll":
        team = "demon";
        break;
      case "snitch":
      case "minionAll":
      case "widow":
      case "spy":
        team = "minion";
        break;
    }

    const message = {};
    this._store.state.players.players.forEach((player) => {
      if (player.id && player.role && player.role.team == team) {
        if (team === "demon") {
          let lunatic = false;
          player.reminders.forEach((reminder) => {
            if (reminder.role === "lunatic") {
              lunatic = true;
              return;
            }
          });
          if ((role === "lunatic" && !lunatic) || (role === "demon" && lunatic))
            return;
        } else if (
          (role === "widow" || role === "spy") &&
          player.role.id != role
        )
          return;
        message[player.id] = [
          "bluff",
          this._store.state.players.bluffs,
          { reliable: true, kind: "bluff", clearInfoVersion },
        ];
      }
    });
    const targetIds = Object.keys(message);
    if (targetIds.length) {
      if (trackBatch) this._trackDeliveryBatch(targetIds, "伪装身份", "bluff");
      this._send("direct", message);
    }
  }

  /**
   * Update demon bluffs based on incoming data. Demon/Luantic only.
   * @param bluffs
   */
  _updateBluff(bluffs) {
    if (!this._isSpectator) return;
    this._store.commit("players/updateBluff", bluffs);
  }

  /**
   * Distribute grimoire to designated players.
   * Takes one of the arguments, everything else will be null.
   * role, seatNum, playerId in a direct message.
   * This will be split server side so that each player only receives their own (sub)message.
   * @param all is the boolean indicator if sending grimoire to everyone
   * @param role is the role being sent a grimoire
   * @param seatNum is the seat number being sent a grimoire
   * @param playerId is the playerId being sent a grimoire, may or may not be seated.
   */
  distributeGrimoire({ all, role, seatNum, playerId }) {
    if (this._isSpectator) return;
    if (!all && !seatNum && !playerId && !role) return;

    const fullGrimoire = !!all || !!playerId ? false : true;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;

    const message = {};
    if (!role) {
      // not specifying a role
      message.clearInfoVersion = clearInfoVersion;
      message.roles = [];
      if (fullGrimoire) {
        message.reminders = [];
      }
      if (all) {
        message.stReminders = [];
      }
      this._store.state.players.players.forEach((player, index) => {
        message.roles.push([
          { index, property: "role", value: player.role.id },
        ]);
        if (fullGrimoire) {
          message.reminders.push([
            { index, property: "reminder", value: player.reminders },
          ]);
        }
        if (all) {
          message.stReminders.push([
            { index, property: "stReminder", value: player.stReminders },
          ]);
        }
      });
      if (Object.keys(message.roles).length) {
        if (all) this._send("grimoire", message);
        if (playerId) {
          if (this._store.state.session.isReview) {
            this._sendDirect(playerId, "grimoire", message);
          } else {
            this._trackDeliveryBatch([playerId], "魔典", "grimoire");
            this._sendReliableDirect(playerId, "grimoire", message, "grimoire");
          }
        }
        if (seatNum) {
          const targetPlayer = this._store.state.players.players[seatNum - 1];
          playerId = targetPlayer && targetPlayer.id;
          if (playerId) {
            this._trackDeliveryBatch([playerId], "魔典", "grimoire");
            this._sendReliableDirect(playerId, "grimoire", message, "grimoire");
          }
        }
      }
    } else {
      // send all roles and reminders when requesting full grimoire (i.e. widow or spy)
      this._store.state.players.players.forEach((player) => {
        if (player.id && player.role && player.role.id == role) {
          message[player.id] = [
            "grimoire",
            { clearInfoVersion, roles: [], reminders: [] },
            { reliable: true, kind: "grimoire", clearInfoVersion },
          ];
          this._store.state.players.players.forEach((player2, index) => {
            message[player.id][1].roles.push([
              { index, property: "role", value: player2.role.id },
            ]);
            if (fullGrimoire) {
              message[player.id][1].reminders.push([
                {
                  index,
                  property: "reminder",
                  value: (player2.reminders || []).filter(
                    (reminder) =>
                      reminder &&
                      reminder.role !== "custom" &&
                      reminder.role !== "storytellerMessage",
                  ),
                },
              ]);
            }
          });
        }
      });
      const targetIds = Object.keys(message);
      if (targetIds.length) {
        this._trackDeliveryBatch(targetIds, "魔典", "grimoire");
        this._send("direct", message);
      }
    }

    // send bluffs
    this.distributeBluffs({
      all,
      role,
      seatNum,
      playerId,
      trackBatch: false,
    });
  }

  /**
   * Update grimoire once received
   * @param payload is the grimoire details.
   */
  _updateGrimoire(payload) {
    this._syncClearInfoVersion(payload && payload.clearInfoVersion);
    // set roles
    payload.roles.forEach((grimRole) => {
      // load role, first from session, the global, then fail gracefully
      const role =
        this._store.state.roles.get(grimRole[0].value) ||
        this._store.getters.rolesJSONbyId.get(grimRole[0].value) ||
        {};
      if (role.team === "traveler") return;
      const player = this._store.state.players.players[grimRole[0].index];
      this._store.commit("players/update", {
        player,
        property: "role",
        value: role,
      });
    });

    // set reminders
    if (payload.reminders) {
      payload.reminders.forEach((grimReminder) => {
        const player = this._store.state.players.players[grimReminder[0].index];
        if (!player) return;
        const existingMessageReminder = Array.isArray(player.reminders)
          ? player.reminders.find(
              (reminder) => reminder && reminder.role === "storytellerMessage",
            )
          : null;
        const value = (grimReminder[0].value || []).filter(
          (reminder) =>
            reminder &&
            reminder.role !== "custom" &&
            reminder.role !== "storytellerMessage",
        );
        if (existingMessageReminder) {
          value.unshift(existingMessageReminder);
        }
        this._store.commit("players/update", {
          player,
          property: "reminders",
          value,
        });
      });
    }
    // set stReminders
    if (payload.stReminders) {
      payload.stReminders.forEach((grimReminder) => {
        const player = this._store.state.players.players[grimReminder[0].index];
        const value = grimReminder[0].value || [];
        this._store.commit("players/update", {
          player,
          property: "reminders",
          value,
        });
        this._store.commit("players/update", {
          player,
          property: "stReminders",
          value,
        });
      });
    }
  }

  sendStorytellerMessage({
    playerId,
    index,
    id,
    text,
    createdAt,
    grantReplies = 0,
  } = {}) {
    if (this._isSpectator) return;
    const cleanText = String(text || "").trim().slice(0, 500);
    if (!playerId || !cleanText) return;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    const messageId =
      String(id || "") ||
      `stmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = String(createdAt || new Date().toISOString());
    const quota =
      Number.isInteger(Number(grantReplies)) && Number(grantReplies) > 0
        ? Math.min(Number(grantReplies), 5)
        : 0;
    this._trackDeliveryBatch([playerId], "传信", "message");
    this._sendReliableDirect(
      playerId,
      "storytellerMessage",
      {
        id: messageId,
        index: Number.isInteger(index) ? index : -1,
        text: cleanText,
        createdAt: timestamp,
        ...(quota > 0 ? { grantReplies: quota } : {}),
        clearInfoVersion,
      },
      "message",
    );
  }

  requestSetReplyQuota({ playerId = "", quota = 0, notify = true } = {}) {
    if (this._isSpectator) return;
    const normalizedQuota =
      Number.isInteger(Number(quota)) && Number(quota) > 0
        ? Math.min(Number(quota), 5)
        : 0;
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    if (normalizedQuota > 0 && playerId && notify) {
      this._trackDeliveryBatch([playerId], "允许回复", "message");
    }
    this._send("setReplyQuota", {
      playerId: normalizedQuota > 0 ? playerId : "",
      quota: normalizedQuota,
      notify: normalizedQuota > 0 ? !!notify : false,
      clearInfoVersion,
    });
  }

  sendPlayerMessage({ text = "" } = {}) {
    if (!this._isSpectator) return;
    const cleanText = String(text || "").trim();
    if (!cleanText) return;
    this._sendDirect("host", "playerMessage", { text: cleanText });
  }

  _queueStorytellerMessageAlert(message) {
    if (!this._storytellerMessageAlertQueue) {
      this._storytellerMessageAlertQueue = [];
    }
    this._storytellerMessageAlertQueue.push(message);
    if (this._isShowingStorytellerMessageAlert) return;
    this._drainStorytellerMessageAlerts();
  }

  async _drainStorytellerMessageAlerts() {
    this._isShowingStorytellerMessageAlert = true;
    try {
      while (
        this._storytellerMessageAlertQueue &&
        this._storytellerMessageAlertQueue.length > 0
      ) {
        const nextText = this._storytellerMessageAlertQueue.shift();
        await this.showInputModal({
          inputType: "alert",
          inputModal: "text",
          inputData: {
            name: [nextText],
          },
        }).catch(() => null);
      }
    } finally {
      this._isShowingStorytellerMessageAlert = false;
    }
  }

  _syncSelfReplyQuotaToken({ quotaUnread = false } = {}) {
    if (!this._isSpectator) return;
    const selfId = this._store.state.session.playerId;
    const quota = this._store.state.session.selfReplyQuota || 0;
    const targetPlayer = this._store.state.players.players.find(
      (player) => player && player.id === selfId,
    );
    if (!targetPlayer) return;

    const existingReminders = Array.isArray(targetPlayer.reminders)
      ? [...targetPlayer.reminders]
      : [];
    const existingIndex = existingReminders.findIndex(
      (item) => item && item.role === "storytellerMessage",
    );
    const existing = existingIndex >= 0 ? existingReminders[existingIndex] : null;
    const existingMessages =
      existing && Array.isArray(existing.messages) ? [...existing.messages] : [];

    if (quota > 0) {
      const hasUnreadMessages = existingMessages.some(
        (item) => item && item.unread,
      );
      const isUnread =
        hasUnreadMessages ||
        quotaUnread ||
        !!(existing && existing.quotaUnread);
      const nextReminder = {
        role: "storytellerMessage",
        name: existingMessages.length
          ? isUnread
            ? "新传信"
            : "传信"
          : "可回复",
        imageAlt: isUnread
          ? "storytellerMessageUnread"
          : "storytellerMessage",
        quotaUnread: quotaUnread || !!(existing && existing.quotaUnread),
        messages: existingMessages,
      };
      if (existingIndex >= 0) {
        existingReminders.splice(existingIndex, 1, nextReminder);
      } else {
        existingReminders.unshift(nextReminder);
      }
      this._store.commit("players/update", {
        player: targetPlayer,
        property: "reminders",
        value: existingReminders,
      });
      return;
    }

    if (existingIndex >= 0) {
      if (!existingMessages.length) {
        existingReminders.splice(existingIndex, 1);
        this._store.commit("players/update", {
          player: targetPlayer,
          property: "reminders",
          value: existingReminders,
        });
      } else if (existing && existing.quotaUnread) {
        const hasUnreadMessages = existingMessages.some(
          (item) => item && item.unread,
        );
        existingReminders.splice(existingIndex, 1, {
          ...existing,
          name: hasUnreadMessages ? "新传信" : "传信",
          imageAlt: hasUnreadMessages
            ? "storytellerMessageUnread"
            : "storytellerMessage",
          quotaUnread: false,
        });
        this._store.commit("players/update", {
          player: targetPlayer,
          property: "reminders",
          value: existingReminders,
        });
      }
    }
  }

  _handleReplyQuotaState({ playerId = "", remaining = 0 } = {}) {
    if (this._isSpectator) return;
    const normalizedQuota =
      Number.isInteger(Number(remaining)) && Number(remaining) > 0
        ? Number(remaining)
        : 0;
    const activePlayerId = normalizedQuota > 0 ? String(playerId || "") : "";
    this._store.commit("session/setActiveReplyQuota", {
      playerId: activePlayerId,
      remaining: normalizedQuota,
    });

    // 清理空消息且已无回复权限的座位信封，并确保有回复权限的座位保留信封入口
    this._store.state.players.players.forEach((player) => {
      if (!player || !Array.isArray(player.reminders)) return;
      const idx = player.reminders.findIndex(
        (item) => item && item.role === "storytellerMessage",
      );
      const isHolder =
        !!activePlayerId && player.id && player.id === activePlayerId;
      if (idx < 0) {
        if (isHolder) {
          this._store.commit("players/update", {
            player,
            property: "reminders",
            value: [
              {
                role: "storytellerMessage",
                name: "可回复",
                imageAlt: "storytellerMessage",
                messages: [],
              },
              ...player.reminders,
            ],
          });
        }
        return;
      }
      const existing = player.reminders[idx];
      const existingMessages = Array.isArray(existing.messages)
        ? existing.messages
        : [];
      if (!existingMessages.length && !isHolder) {
        const nextReminders = [...player.reminders];
        nextReminders.splice(idx, 1);
        this._store.commit("players/update", {
          player,
          property: "reminders",
          value: nextReminders,
        });
      }
    });
  }

  _handleReplyQuotaUpdate({
    remaining = 0,
    granted = false,
    clearInfoVersion,
  } = {}) {
    if (!this._isSpectator) return;
    this._syncClearInfoVersion(clearInfoVersion);
    const normalizedQuota =
      Number.isInteger(Number(remaining)) && Number(remaining) > 0
        ? Number(remaining)
        : 0;
    this._store.commit("session/setSelfReplyQuota", normalizedQuota);
    this._syncSelfReplyQuotaToken({
      quotaUnread: !!(granted && normalizedQuota > 0),
    });
    if (granted && normalizedQuota > 0) {
      this._queueStorytellerMessageAlert(
        `说书人已允许你回复 ${normalizedQuota} 次，请点击座位旁的信封标记进行回复。`,
      );
    }
  }

  _handleStorytellerMessage({
    id,
    index,
    text,
    createdAt,
    grantReplies = 0,
    clearInfoVersion,
  } = {}) {
    if (!this._isSpectator) return;
    const cleanText = String(text || "").trim().slice(0, 500);
    if (!cleanText) return;
    this._syncClearInfoVersion(clearInfoVersion);

    const players = this._store.state.players.players;
    const selfId = this._store.state.session.playerId;
    const targetPlayer =
      players.find((player) => player && player.id === selfId) ||
      (Number.isInteger(index) && index >= 0 ? players[index] : null);
    if (!targetPlayer) return;

    const quota =
      Number.isInteger(Number(grantReplies)) && Number(grantReplies) > 0
        ? Math.min(Number(grantReplies), 5)
        : 0;
    if (quota > 0) {
      this._store.commit("session/setSelfReplyQuota", quota);
    }

    const messageId =
      String(id || "") ||
      `stmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = String(createdAt || new Date().toISOString());

    const existingReminders = Array.isArray(targetPlayer.reminders)
      ? [...targetPlayer.reminders]
      : [];
    const existingIndex = existingReminders.findIndex(
      (item) => item && item.role === "storytellerMessage",
    );
    const existingMessages =
      existingIndex >= 0 && Array.isArray(existingReminders[existingIndex].messages)
        ? [...existingReminders[existingIndex].messages]
        : [];
    if (existingMessages.some((item) => item && item.id === messageId)) {
      return;
    }

    const nextMessages = [
      {
        id: messageId,
        sender: "storyteller",
        text: cleanText,
        createdAt: timestamp,
        unread: true,
      },
      ...existingMessages,
    ];
    const nextReminder = {
      role: "storytellerMessage",
      name: "新传信",
      imageAlt: "storytellerMessageUnread",
      quotaUnread: quota > 0,
      messages: nextMessages,
    };
    if (existingIndex >= 0) {
      existingReminders.splice(existingIndex, 1, nextReminder);
    } else {
      existingReminders.unshift(nextReminder);
    }

    this._store.commit("players/update", {
      player: targetPlayer,
      property: "reminders",
      value: existingReminders,
    });

    const alertBody =
      quota > 0
        ? `收到说书人传信：\n${cleanText}\n\n（说书人已允许你回复 ${quota} 次，点击座位旁信封即可回复）`
        : `收到说书人传信：\n${cleanText}`;
    this._queueStorytellerMessageAlert(alertBody);
  }

  _handlePlayerMessage({ id, playerId, seat, name, text, createdAt } = {}) {
    if (this._isSpectator) return;
    const cleanText = String(text || "").trim();
    if (!cleanText || !playerId) return;

    const players = this._store.state.players.players;
    let targetIndex = players.findIndex(
      (player) => player && player.id === playerId,
    );
    if (
      targetIndex < 0 &&
      Number.isInteger(seat) &&
      seat >= 0 &&
      players[seat]
    ) {
      targetIndex = seat;
    }
    const targetPlayer = targetIndex >= 0 ? players[targetIndex] : null;
    if (!targetPlayer) return;

    const messageId =
      String(id || "") ||
      `plmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = String(createdAt || new Date().toISOString());

    const existingReminders = Array.isArray(targetPlayer.reminders)
      ? [...targetPlayer.reminders]
      : [];
    const existingIndex = existingReminders.findIndex(
      (item) => item && item.role === "storytellerMessage",
    );
    const existingMessages =
      existingIndex >= 0 && Array.isArray(existingReminders[existingIndex].messages)
        ? [...existingReminders[existingIndex].messages]
        : [];
    if (existingMessages.some((item) => item && item.id === messageId)) {
      return;
    }

    const isViewingThisSeat =
      !!this._store.state.modals.storytellerMessage &&
      this._store.state.session.activeMessagePlayerId === targetPlayer.id;

    const nextMessages = [
      {
        id: messageId,
        sender: "player",
        text: cleanText,
        createdAt: timestamp,
        unread: !isViewingThisSeat,
      },
      ...existingMessages,
    ];
    const hasUnread = nextMessages.some((msg) => msg && msg.unread);
    const nextReminder = {
      role: "storytellerMessage",
      name: hasUnread ? "新传信" : "传信",
      imageAlt: hasUnread ? "storytellerMessageUnread" : "storytellerMessage",
      messages: nextMessages,
    };
    if (existingIndex >= 0) {
      existingReminders.splice(existingIndex, 1, nextReminder);
    } else {
      existingReminders.unshift(nextReminder);
    }

    this._store.commit("players/update", {
      player: targetPlayer,
      property: "reminders",
      value: existingReminders,
    });

    if (!isViewingThisSeat) {
      const displayName =
        String(targetPlayer.name || name || "玩家").trim() || "玩家";
      const preview =
        [...cleanText].length > 28
          ? `${[...cleanText].slice(0, 28).join("")}…`
          : cleanText;
      const noticeId = `plmsg-toast-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 6)}`;
      this._store.commit("addNotification", {
        id: noticeId,
        text: `收到 ${targetIndex + 1}号位（${displayName}）传信：${preview}`,
      });
      setTimeout(() => this._store.commit("removeNotification", noticeId), 4200);
    }
  }

  _handlePlayerMessageAccepted({ id, text, createdAt, remaining = 0 } = {}) {
    if (!this._isSpectator) return;
    const normalizedQuota =
      Number.isInteger(Number(remaining)) && Number(remaining) > 0
        ? Number(remaining)
        : 0;
    this._store.commit("session/setSelfReplyQuota", normalizedQuota);

    const selfId = this._store.state.session.playerId;
    const targetPlayer = this._store.state.players.players.find(
      (player) => player && player.id === selfId,
    );
    const cleanText = String(text || "").trim();
    if (targetPlayer && cleanText) {
      const messageId =
        String(id || "") ||
        `plmsg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timestamp = String(createdAt || new Date().toISOString());
      const existingReminders = Array.isArray(targetPlayer.reminders)
        ? [...targetPlayer.reminders]
        : [];
      const existingIndex = existingReminders.findIndex(
        (item) => item && item.role === "storytellerMessage",
      );
      const existingMessages =
        existingIndex >= 0 &&
        Array.isArray(existingReminders[existingIndex].messages)
          ? [...existingReminders[existingIndex].messages]
          : [];
      if (!existingMessages.some((item) => item && item.id === messageId)) {
        const nextMessages = [
          {
            id: messageId,
            sender: "player",
            text: cleanText,
            createdAt: timestamp,
            unread: false,
          },
          ...existingMessages,
        ];
        const hasUnread = nextMessages.some((msg) => msg && msg.unread);
        const nextReminder = {
          role: "storytellerMessage",
          name: hasUnread ? "新传信" : "传信",
          imageAlt: hasUnread
            ? "storytellerMessageUnread"
            : "storytellerMessage",
          quotaUnread: false,
          messages: nextMessages,
        };
        if (existingIndex >= 0) {
          existingReminders.splice(existingIndex, 1, nextReminder);
        } else {
          existingReminders.unshift(nextReminder);
        }
        this._store.commit("players/update", {
          player: targetPlayer,
          property: "reminders",
          value: existingReminders,
        });
      }
    }
    this._store.commit("session/recordPlayerMessageResult", {
      ok: true,
      reason: "",
    });
  }

  async _handlePlayerMessageRejected({ reason = "", maxLength = 100 } = {}) {
    if (!this._isSpectator) return;
    if (reason === "noQuota") {
      this._store.commit("session/setSelfReplyQuota", 0);
      this._syncSelfReplyQuotaToken();
    }
    this._store.commit("session/recordPlayerMessageResult", {
      ok: false,
      reason,
    });
    const reasonText =
      reason === "hostOffline"
        ? "说书人当前离线，消息未发送，回复次数未扣除。"
        : reason === "noQuota"
          ? "当前没有可用的回复次数。"
          : reason === "tooLong"
            ? `回复内容超过 ${maxLength} 字上限，请精简后重试。`
            : reason === "empty"
              ? "回复内容不能为空。"
              : "回复发送失败，请稍后重试。";
    await this._alertPopup(reasonText);
  }

  clearDistributedPlayerInfo() {
    if (this._isSpectator) return;
    this._pendingBatches = [];
    const clearInfoVersion = this._store.state.session.clearInfoVersion;
    const playerIds = new Set(Object.keys(this._players));
    this._store.state.players.players.forEach(({ id }) => {
      if (id) playerIds.add(id);
    });
    playerIds.delete(this._store.state.session.playerId);

    const message = {};
    playerIds.forEach((playerId) => {
      message[playerId] = ["clearPlayerInfo", { clearInfoVersion }];
    });
    if (Object.keys(message).length) {
      this._send("direct", message);
    }
  }

  _clearPlayerInfo(params) {
    if (!this._isSpectator) return;
    const version = Number(
      params && typeof params === "object" ? params.clearInfoVersion : params,
    );
    if (Number.isInteger(version) && version > 0) {
      if (version <= this._store.state.session.clearInfoVersion) return;
      this._store.commit("players/clearKnownInfo");
      this._store.commit("session/setSelfReplyQuota", 0);
      this._store.commit("session/setClearInfoVersion", version);
      return;
    }
    this._store.commit("players/clearKnownInfo");
    this._store.commit("session/setSelfReplyQuota", 0);
  }

  /**
   * A player nomination. ST only
   * This also syncs the voting speed to the players.
   * Payload can be an object with {nomination} property or just the nomination itself, or undefined.
   * Passing { nomination: false, recorded: true } closes a recorded vote.
   * @param payload [nominator, nominee]|{nomination}
   */
  nomination(payload) {
    if (this._isSpectator) return;
    const isPayloadObject =
      payload && !Array.isArray(payload) && typeof payload === "object";
    const nomination = isPayloadObject ? payload.nomination : payload;
    const day = isPayloadObject ? payload.day : undefined;
    const recorded = isPayloadObject && payload.recorded;
    const players = this._store.state.players.players;
    if (
      !nomination ||
      (players.length > nomination[0] && players.length > nomination[1])
    ) {
      this.setVotingSpeed(this._store.state.session.votingSpeed);
      const recordedPayload =
        !nomination && recorded
          ? {
              nomination: false,
              day,
              recorded: true,
              ...this._voteHistoryPayload(),
            }
          : null;
      this._send(
        "nomination",
        nomination
          ? { nomination, day }
          : recorded
          ? recordedPayload
          : nomination,
      );
    }
  }

  /**
   * Set the isVoteInProgress status. ST only
   */
  setVoteInProgress() {
    if (this._isSpectator) return;
    const { session, players } = this._store.state;
    this._send("isVoteInProgress", session.isVoteInProgress);
    if (
      !session.isVoteInProgress &&
      session.isSecretVote &&
      session.nomination &&
      session.lockedVote > players.players.length
    ) {
      this._send("votes", Array.from(session.votes));
    }
  }

  voteReadyStatePayload() {
    const {
      voteReadyStatus,
      voteReadyEligibleSeats,
      voteReadySeats,
      voteReadyDismissedSeats,
    } = this._store.state.session;
    return {
      status: voteReadyStatus,
      eligibleSeats: Array.from(voteReadyEligibleSeats || []),
      readySeats: Array.from(voteReadySeats || []),
      dismissedSeats: Array.from(voteReadyDismissedSeats || []),
    };
  }

  sendVoteReadyState() {
    if (this._isSpectator) return;
    this._send("voteReadyState", this.voteReadyStatePayload());
  }

  sendVoteReady(seat) {
    if (!this._isSpectator) return;
    this._sendDirect("host", "voteReady", seat);
  }

  sendVoteReadyDismissed(seat) {
    if (!this._isSpectator) return;
    this._sendDirect("host", "voteReadyDismissed", seat);
  }

  _updateVoteReadyState(payload = {}) {
    if (!this._isSpectator) return;
    this._store.commit("session/setVoteReadyState", payload);
  }

  /**
   * Send the current phase status. ST only
   */
  setPhaseIndex() {
    if (this._isSpectator) return;
    const previousPhase = phaseOf(this._lastSentPhaseIndex);
    const currentPhaseIndex = this._store.state.grimoire.phaseIndex;
    const currentPhase = phaseOf(currentPhaseIndex);
    this._send("phaseIndex", this._store.state.grimoire.phaseIndex);
    this._send("isNight", this._store.state.grimoire.isNight);
    if (previousPhase === PHASE_NIGHT && currentPhase === PHASE_DAWN) {
      this._publishAllDeathStates();
    }
    this._lastSentPhaseIndex = currentPhaseIndex;
  }

  /**
   * Send the isVoteHistoryAllowed state. ST only
   */
  setVoteHistoryAllowed() {
    if (this._isSpectator) return;
    this._send(
      "isVoteHistoryAllowed",
      this._store.state.session.isVoteHistoryAllowed,
    );
  }

  /**
   * Send the voting speed. ST only
   * @param votingSpeed voting speed in seconds, minimum 1
   */
  setVotingSpeed(votingSpeed) {
    if (this._isSpectator) return;
    if (votingSpeed) {
      this._send("votingSpeed", votingSpeed);
    }
  }

  /**
   * Set which player is on the block. ST only
   * @param playerIndex, player id or -1 for empty
   */
  setMarked(payload) {
    if (this._isSpectator) return;
    const val = payload && typeof payload === "object" ? payload.val : payload;
    this._send("marked", {
      val: Number.isInteger(val) ? val : -1,
      force: true,
    });
  }

  /**
   * Clear the vote history for everyone. ST only
   */
  clearVoteHistory() {
    if (this._isSpectator) return;
    this._send("clearVoteHistory");
  }

  setNominationMarks() {
    if (this._isSpectator) return;
    const session = this._store.state.session;
    this._send("nominationMarks", {
      nominatorsByDay: session.nominationNominatorsByDay,
      nomineesByDay: session.nominationNomineesByDay,
    });
  }

  _isExileNomination() {
    const { session, players } = this._store.state;
    if (!session.nomination) return false;
    const nominee = players.players[session.nomination[1]];
    return !!(nominee && nominee.role && nominee.role.team === "traveler");
  }

  _canPlayerVote(player, isExile = this._isExileNomination()) {
    if (!player) return false;
    if (isExile) return true;
    return !player.isDead || (!player.isVoteless && !player.isSecretVoteless);
  }

  _nextEligibleVoteLock(fromStep) {
    const { session, players } = this._store.state;
    const total = players.players.length;
    if (!session.nomination || !total) return total + 1;
    const nomineeIndex = session.nomination[1];
    const isExile = this._isExileNomination();
    for (let step = Math.max(1, fromStep); step <= total; step++) {
      const seatIndex = (nomineeIndex + step) % total;
      if (this._canPlayerVote(players.players[seatIndex], isExile)) {
        return step;
      }
    }
    return total + 1;
  }

  /**
   * Send a vote. Player or ST
   * @param index Seat of the player
   */
  vote([index]) {
    if (this._isSpectator && !this._store.state.session.isStorytellerOnline) {
      return;
    }
    const { session, players } = this._store.state;
    if (!session.nomination) return;
    const player = players.players[index];
    if (!player) return;
    const isExile = this._isExileNomination();
    if (this._isSpectator) {
      if (!session.isVoteInProgress) return;
      if (session.playerId !== player.id) return;
      if (!this._canPlayerVote(player, isExile)) return;
      const total = players.players.length;
      const indexAdjusted =
        (index - 1 + total - session.nomination[1]) % total;
      if (indexAdjusted !== session.lockedVote - 1) return;
      // 玩家投票统一先发给说书人裁决，再由说书人权威广播并切到下一位
      this._sendDirect("host", "vote", [
        index,
        session.votes[index] || 0,
        false,
      ]);
      return;
    }

    if (isExile || !session.isSecretVote) {
      this._send("vote", [index, session.votes[index] || 0, true]);
    } else if (player.id) {
      this._sendDirect(player.id, "vote", [
        index,
        session.votes[index] || 0,
        true,
      ]);
    }
  }

  /**
   * Send a status change to whether anonymous votes are in progress. ST to players only
   */
  setSecretVote(isSecretVote) {
    if (this._isSpectator) return;
    this._send("secretVote", isSecretVote);
  }

  _handleSecretVote(isSecretVote) {
    if (!this._isSpectator) return;
    this._store.state.session.isSecretVote = isSecretVote;
  }

  setBootlegger(content) {
    if (this._isSpectator) return;
    this._send("bootlegger", content);
  }

  _handleSetBootlegger(content) {
    if (!this._isSpectator) return;
    this._store.state.session.bootlegger = content;
  }

  setUseOldOrder(isUseOldOrder) {
    if (this._isSpectator) return;
    this._send("useOldOrder", isUseOldOrder);
  }

  _handleSetUseOldOrder(isUseOldOrder) {
    if (!this._isSpectator) return;
    this._store.state.session.isUseOldOrder = isUseOldOrder;
  }

  setUseOldRole(isUseOldRole) {
    if (this._isSpectator) return;
    this._send("useOldRole", isUseOldRole);
  }

  _handleSetUseOldRole(isUseOldRole) {
    if (!this._isSpectator) return;
    this._store.state.session.isUseOldRole = isUseOldRole;
  }

  setIsReview(isReview) {
    if (this._isSpectator) return;
    this._send("isReview", isReview);
  }

  _handleSetIsReview(isReview) {
    if (!this._isSpectator) return;
    this._store.state.session.isReview = isReview;
    if (isReview) {
      this._store.commit("session/setMarkedPlayer", -1);
    }
  }

  _publishedRoomReviewRecords() {
    const currentSessionId = String(this._store.state.session.sessionId || "");
    if (!currentSessionId) return [];
    const records = this._store.state.session.grimoireHistoryRecords || [];
    return records
      .filter(
        (record) =>
          record &&
          record.pushedAt &&
          record.reviewFingerprint &&
          record.sessionId === currentSessionId,
      )
      .slice(0, 20);
  }

  sendReviewDetails(playerId = "", reviewFingerprints = null) {
    if (this._isSpectator) return;
    if (Array.isArray(reviewFingerprints) && reviewFingerprints.length) {
      const wanted = new Set(reviewFingerprints.map((fp) => String(fp || "")));
      const published = this._publishedRoomReviewRecords();
      // 按时间从旧到新补发，保证玩家端默认选中最新一局复盘
      [...published].reverse().forEach((record) => {
        if (wanted.has(record.reviewFingerprint)) {
          this._sendDirect(playerId, "reviewDetails", record);
        }
      });
      return;
    }
    const details = this._store.state.session.grimoireHistory || {};
    if (!details.reviewFingerprint || !details.pushedAt) return;
    this._sendDirect(playerId, "reviewDetails", details);
  }

  _handleRequestReviewDetails(params) {
    if (this._isSpectator || !params) return;
    if (typeof params === "string") {
      this.sendReviewDetails(params);
      return;
    }
    const playerId = String(params.playerId || "");
    if (!playerId) return;
    const reviewFingerprints = Array.isArray(params.reviewFingerprints)
      ? params.reviewFingerprints
      : null;
    this.sendReviewDetails(playerId, reviewFingerprints);
  }

  sendReviewDetailsFingerprint(playerId = "") {
    if (this._isSpectator) return;
    const reviewFingerprints = this._publishedRoomReviewRecords().map(
      (record) => record.reviewFingerprint,
    );
    if (!reviewFingerprints.length) return;
    this._sendDirect(playerId, "reviewDetailsFingerprint", {
      reviewFingerprint: reviewFingerprints[0],
      reviewFingerprints,
    });
  }

  _handleReviewDetailsFingerprint(details = {}) {
    if (!this._isSpectator) return;
    let incomingFingerprints = [];
    if (typeof details === "string") {
      if (details) incomingFingerprints = [details];
    } else if (details && typeof details === "object") {
      if (Array.isArray(details.reviewFingerprints)) {
        incomingFingerprints = details.reviewFingerprints
          .map((fp) => String(fp || ""))
          .filter(Boolean);
      } else if (details.reviewFingerprint) {
        incomingFingerprints = [String(details.reviewFingerprint)];
      }
    }
    if (!incomingFingerprints.length) return;
    const receivedRecords =
      this._store.state.session.receivedReviewDetailsRecords || [];
    const deletedFingerprints =
      this._store.state.session.deletedReviewDetailsFingerprints || [];
    const receivedSet = new Set([
      ...receivedRecords
        .map((record) => String((record && record.reviewFingerprint) || ""))
        .filter(Boolean),
      ...deletedFingerprints.map((fp) => String(fp || "")).filter(Boolean),
    ]);
    const missingFingerprints = incomingFingerprints.filter(
      (fp) => !receivedSet.has(fp),
    );
    if (!missingFingerprints.length) return;
    this._sendDirect("host", "requestReviewDetails", {
      playerId: this._store.state.session.playerId,
      reviewFingerprints: missingFingerprints,
    });
  }

  _updateReviewDetails(details) {
    if (!this._isSpectator) return;
    this._store.commit("session/receiveReviewDetails", details);
  }

  /**
   * Handle an incoming vote, but only if it is from ST or unlocked.
   * @param index
   * @param vote
   * @param fromST
   */
  _handleVote([index, vote, fromST]) {
    const { session, players } = this._store.state;
    if (!session.nomination) return;
    const votingPlayer = players.players[index];
    if (!votingPlayer) return;
    const isExile = this._isExileNomination();
    const playerCount = players.players.length;
    const indexAdjusted =
      (index - 1 + playerCount - session.nomination[1]) % playerCount;

    if (!this._isSpectator) {
      if (fromST) return;
      if (!session.isVoteInProgress) return;
      if (indexAdjusted !== session.lockedVote - 1) return;
      if (!this._canPlayerVote(votingPlayer, isExile)) return;

      const voteWeight = isExile
        ? 1
        : Math.max(1, Number(votingPlayer.votes) || 1);
      const finalVote = vote ? voteWeight : 0;
      this._store.commit("session/vote", [index, finalVote]);

      if (isExile || !session.isSecretVote) {
        this._send("vote", [index, finalVote, true]);
      } else if (votingPlayer.id) {
        this._sendDirect(votingPlayer.id, "vote", [index, finalVote, true]);
      }

      const nextStep = this._nextEligibleVoteLock(session.lockedVote + 1);
      this._store.commit("session/lockVote", nextStep);
      if (nextStep > playerCount) {
        this._store.commit("session/setVoteInProgress", false);
      }
      return;
    }

    if (!fromST && !this._canPlayerVote(votingPlayer, isExile)) return;
    const voteId = votingPlayer.id;
    if (
      voteId != session.playerId &&
      session.isSecretVote &&
      session.isVoteInProgress &&
      !isExile
    ) {
      return;
    }
    if (fromST || indexAdjusted === session.lockedVote - 1) {
      this._store.commit("session/vote", [index, vote]);
    }
  }

  /**
   * Reveal the full vote state after a secret vote ends. Player only
   * @param votes
   * @private
   */
  _handleVotes(votes = []) {
    if (!this._isSpectator) return;
    if (!Array.isArray(votes)) return;
    const { players } = this._store.state.players;
    for (let index = 0; index < players.length; index++) {
      this._store.commit("session/vote", [index, votes[index] || 0]);
    }
  }

  /**
   * Publish a full vote state replacement. ST only
   */
  clearVotes() {
    if (this._isSpectator) return;
    this._send("votes", Array.from(this._store.state.session.votes));
  }

  /**
   * Lock a vote. ST only
   */
  lockVote() {
    if (this._isSpectator) return;
    const { lockedVote, votes, nomination, isSecretVote } =
      this._store.state.session;
    const { players } = this._store.state.players;
    if (!nomination || !players.length || lockedVote <= 1) {
      this._send("lock", [lockedVote, null]);
      return;
    }
    const isExile = this._isExileNomination();
    const index =
      (((nomination[1] + lockedVote - 1) % players.length) + players.length) %
      players.length;
    const payloadVote = isSecretVote && !isExile ? null : votes[index] || 0;
    this._send("lock", [lockedVote, payloadVote]);
  }

  /**
   * Update vote lock and the locked vote, if it differs. Player only
   * @param lock
   * @param vote
   * @private
   */
  _handleLock([lock, vote]) {
    if (!this._isSpectator) return;
    this._store.commit("session/lockVote", lock);

    if (lock > 1 && vote !== null && vote !== undefined) {
      const { lockedVote, nomination, isSecretVote, playerId } =
        this._store.state.session;
      const { players } = this._store.state.players;
      if (!nomination || !players.length) return;
      const isExile = this._isExileNomination();
      const index =
        (((nomination[1] + lockedVote - 1) % players.length) + players.length) %
        players.length;
      const voteId = players[index] && players[index].id;
      // During secret voting, only the current player's own locked vote is shown.
      const displayVote =
        isSecretVote && !isExile && voteId !== playerId ? false : vote;
      if (this._store.state.session.votes[index] !== displayVote) {
        this._store.commit("session/vote", [index, displayVote]);
      }
    }
  }

  /**
   * Swap two player seats. ST only
   * @param payload
   */
  swapPlayer(payload) {
    if (this._isSpectator) return;
    this._send("swap", payload);
  }

  /**
   * Move a player to another seat. ST only
   * @param payload
   */
  movePlayer(payload) {
    if (this._isSpectator) return;
    this._send("move", payload);
  }

  /**
   * Remove a player. ST only
   * @param payload
   */
  removePlayer(payload) {
    if (this._isSpectator) return;
    this._send("remove", payload);
  }

  /**
   * Sync seated player status.
   * @param isSecretVoteless boolean says if this player is secretly voteless.
   */
  _handleSyncPlayerStatus({ isSecretVoteless, isWraith, isUsingWraith }) {
    if (!this._isSpectator) return;
    if (this._store.state.session.claimedSeat === -1) return;

    if (this._store.state.session.isSecretVote && isSecretVoteless) {
      this._store.commit("players/update", {
        player:
          this._store.state.players.players[
            this._store.state.session.claimedSeat
          ],
        property: "isVoteless",
        value: isSecretVoteless,
      });
    }

    this._store.commit("session/setIsRole", {
      role: "wraith",
      property: "active",
      value: isWraith,
    });
    this._store.commit("session/setIsRole", {
      role: "wraith",
      property: "using",
      value: isUsingWraith,
      st: true,
    });
  }

  /**
   * Send out timer.
   * @param payload
   */
  setTimer(payload) {
    if (this._isSpectator) return;
    this._send("setTimer", payload);
  }

  /**
   * Update timer when received.
   * @param payload
   */
  _handleSetTimer(time) {
    this._store.commit("session/setTimer", time);
  }

  /**
   * Send out starting timer.
   * @param payload
   */
  startTimer(payload) {
    if (this._isSpectator) return;
    this._send("startTimer", payload);
  }

  /**
   * Starting timer.
   */
  _handleStartTimer(payload) {
    this._store.commit("session/startTimer", payload);
  }

  /**
   * Send out starting timer.
   * @param payload
   */
  stopTimer(payload) {
    if (this._isSpectator) return;
    this._send("stopTimer", payload);
  }

  /**
   * Starting timer.
   */
  _handleStopTimer() {
    this._store.commit("session/stopTimer");
  }
}

class LiveLobby {
  constructor(store) {
    this._wss = `${window.location.protocol === "https:" ? "wss" : "ws"}://${
      window.location.host
    }/lobby/`;
    this._socket = null;
    this._isSpectator = true;
    this._isAlive = true;
    this._store = store;
    this._heartbeatTimer = null;
    this._reconnectTimer = null;
    this._resumeCheckTimer = null;
    this._lastResumeCheckAt = 0;
    this._requestId = 0;
    this._requests = new Map();
    this._pings = {}; // map of player IDs to ping
  }

  /**
   * Open a new session for lobby.
   * @private
   */
  _open() {
    this.disconnect();
    const socket = new WebSocket(this._wss);
    this._socket = socket;
    if (this._socket === null) {
      this._store.commit("session/setReconnecting", true);
      this._reconnectTimer = setTimeout(() => this.connect(), 3 * 1000);
      return;
    }
    socket.addEventListener("message", this._handleMessage.bind(this));
    socket.onopen = this._onOpen.bind(this);
    socket.onclose = (err) => {
      if (this._socket !== socket) return;
      this._socket = null;
      clearTimeout(this._resumeCheckTimer);
      this._resumeCheckTimer = null;
      this._stopHeartbeat();
      if (err.code !== 1000) {
        // connection interrupted, reconnect after 3 seconds
        this._reconnectTimer = setTimeout(() => this.connect(), 3 * 1000);
      }
    };
  }

  /**
   * Send a message through the socket.
   * @param command
   * @param params
   * @private
   */
  _send(command, params, feedback = false) {
    if (this._socket && this._socket.readyState === 1) {
      this._socket.send(JSON.stringify([command, params, feedback]));
    }
  }

  /**
   * Send a message directly to a single playerId, if provided.
   * Otherwise broadcast it.
   * @param playerId player ID or "host", optional
   * @param command
   * @param params
   * @private
   */
  _sendDirect(playerId, command, params, feedback = false) {
    if (playerId) {
      this._send("direct", { [playerId]: [command, params] }, feedback);
    } else {
      this._send(command, params, feedback);
    }
  }

  _onOpen() {
    clearTimeout(this._resumeCheckTimer);
    this._resumeCheckTimer = null;
    this._startHeartbeat();
  }

  verifyConnectionOnResume() {
    if (window.location.pathname !== "/") return;
    if (!this._socket || this._socket.readyState > 1) {
      this.connect();
      return;
    }
    if (this._socket.readyState === 0) return;
    const now = Date.now();
    if (now - this._lastResumeCheckAt < 1000) return;
    this._lastResumeCheckAt = now;

    const socket = this._socket;
    clearTimeout(this._resumeCheckTimer);
    this._send("refreshRooms");
    this._resumeCheckTimer = setTimeout(() => {
      this._resumeCheckTimer = null;
      if (this._socket !== socket) return;
      // 半开僵尸连接无响应，强制重连拉取最新房间列表
      this.connect();
    }, 2500);
  }

  _whenOpen() {
    if (this._socket && this._socket.readyState === 1) {
      return Promise.resolve();
    }
    if (!this._socket || this._socket.readyState > 1) this._open();
    return new Promise((resolve, reject) => {
      const socket = this._socket;
      const timeout = setTimeout(() => reject(new Error("连接超时")), 5000);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timeout);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "close",
        () => {
          clearTimeout(timeout);
          reject(new Error("连接已关闭"));
        },
        { once: true },
      );
    });
  }

  async _request(command, params = {}) {
    await this._whenOpen();
    return new Promise((resolve, reject) => {
      const requestId = `${Date.now()}-${++this._requestId}`;
      const timeout = setTimeout(() => {
        this._requests.delete(requestId);
        reject(new Error("请求超时"));
      }, 5000);
      this._requests.set(requestId, { resolve, reject, timeout });
      this._send(command, { ...params, requestId });
    });
  }

  _resolveRequest(params) {
    const requestId = params && params.requestId;
    const request = this._requests.get(requestId);
    if (!request) return;
    clearTimeout(request.timeout);
    this._requests.delete(requestId);
    request.resolve(params);
  }

  _clearLocalIdentity() {
    this._store.commit("session/setPlayerId", "");
    this._store.commit("session/setPlayerSecret", "");
    this._store.dispatch("resetRoomState");
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._sendHeartbeat();
    this._heartbeatTimer = setInterval(
      () => this._sendHeartbeat(),
      PLAYER_HEARTBEAT_INTERVAL,
    );
  }

  _stopHeartbeat() {
    clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  async _sendHeartbeat() {
    const playerId = this._store.state.session.playerId;
    const playerSecret = this._store.state.session.playerSecret;
    if (!playerId || !playerSecret) return;
    try {
      const result = await this._request("playerHeartbeat", {
        playerId,
        playerSecret,
      });
      if (!result.ok && result.reason !== "rateLimited")
        this._clearLocalIdentity();
    } catch (e) {
      // Connection errors are handled by socket reconnect.
    }
  }

  _handleMessage({ data }) {
    clearTimeout(this._resumeCheckTimer);
    this._resumeCheckTimer = null;
    let command, params;
    try {
      [command, params] = JSON.parse(data);
    } catch (err) {
      return;
    }
    switch (command) {
      case "setRooms":
        this.setRooms(params);
        break;
      case "setRoomDetails":
        this.setRoomDetails(params);
        break;
      case "addRoom":
        this.addRoom(params);
        break;
      case "removeRoom":
        this.removeRoom(params);
        break;
      case "identifyPlayerResult":
      case "createRoomResult":
      case "joinRoomResult":
      case "takeoverHostResult":
      case "validateSessionResult":
      case "playerHeartbeatResult":
        this._resolveRequest(params);
        break;
    }
  }

  refreshRooms() {
    this._send("refreshRoomsLive");
  }

  async identifyPlayer(profile = {}) {
    const result = await this._request("identifyPlayer", {
      candidatePlayerId: this._store.state.session.playerId,
      candidatePlayerSecret: this._store.state.session.playerSecret,
      profile,
    });
    if (result.playerId) {
      this._store.commit("session/setPlayerId", result.playerId);
    }
    if (result.playerSecret) {
      this._store.commit("session/setPlayerSecret", result.playerSecret);
    }
    return result;
  }

  async createRoom({ profile, playerCount, password }) {
    const identity = await this.identifyPlayer(profile);
    if (!identity.playerId) return { ok: false, reason: identity.reason };
    const result = await this._request("createRoom", {
      playerId: identity.playerId,
      playerSecret:
        identity.playerSecret || this._store.state.session.playerSecret,
      profile,
      playerCount,
      password,
    });
    if (!result.ok && result.reason === "账户不存在")
      this._clearLocalIdentity();
    return result;
  }

  async joinRoom({ profile, roomCode, password = "" }) {
    const identity = await this.identifyPlayer(profile);
    if (!identity.playerId) return { ok: false, reason: identity.reason };
    const result = await this._request("joinRoom", {
      playerId: identity.playerId,
      playerSecret:
        identity.playerSecret || this._store.state.session.playerSecret,
      profile,
      roomCode,
      password,
    });
    if (!result.ok && result.reason === "账户不存在")
      this._clearLocalIdentity();
    return result;
  }

  async takeoverHost({ profile, roomCode, takeoverCode }) {
    const identity = await this.identifyPlayer(profile);
    if (!identity.playerId) return { ok: false, reason: identity.reason };
    const result = await this._request("takeoverHost", {
      playerId: identity.playerId,
      playerSecret:
        identity.playerSecret || this._store.state.session.playerSecret,
      profile,
      roomCode,
      takeoverCode,
    });
    if (!result.ok && result.reason === "账户不存在")
      this._clearLocalIdentity();
    return result;
  }

  async validateSession({ roomCode, clearOnInvalid = false } = {}) {
    const playerId = this._store.state.session.playerId;
    const playerSecret = this._store.state.session.playerSecret;
    if (!playerId || !playerSecret || !roomCode) {
      if (clearOnInvalid) this._clearLocalIdentity();
      return {
        ok: false,
        reason: !playerSecret && playerId ? "accountMissing" : "",
      };
    }
    const result = await this._request("validateSession", {
      playerId,
      playerSecret,
      roomCode,
    });
    if (!result.ok && result.reason !== "rateLimited" && clearOnInvalid)
      this._clearLocalIdentity();
    return result;
  }

  /**
   * Connect to a new live session to the lobby to receive information about available rooms.
   * Set a unique playerId if there isn't one yet.
   */
  connect() {
    this._pings = {};
    this._store.commit("session/setPlayerCount", 0);
    this._store.commit("session/setPing", 0);
    this._isSpectator = this._store.state.session.isSpectator;
    this._open();
  }

  /**
   * Close the current session, if any.
   */
  disconnect() {
    this._pings = {};
    this._store.commit("session/setPlayerCount", 0);
    this._store.commit("session/setPing", 0);
    this._store.commit("session/setReconnecting", false);
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._resumeCheckTimer);
    this._resumeCheckTimer = null;
    this._stopHeartbeat();
    if (this._socket) {
      const socket = this._socket;
      this._socket = null;
      socket.close(1000);
    }
  }

  /**
   * Set the full list of available rooms
   * @param params full list of all existing channels
   * @private
   */
  setRooms(params) {
    if (!Array.isArray(params)) return;
    this._store.commit("session/setRooms", params);
  }

  setRoomDetails(params) {
    if (!Array.isArray(params)) return;
    this._store.commit("session/setRoomDetails", params);
  }

  /**
   * Add rooms to the existing list
   * @param params full list of all existing channels
   * @private
   */
  addRoom(params) {
    if (typeof params != "string") return;
    const rooms = this._store.state.session.rooms || [];
    if (rooms.includes(params)) return;
    this._store.commit("session/setRooms", [...rooms, params]);
  }

  /**
   * Remove rooms from the existing list
   * @param params full list of all existing channels
   * @private
   */
  removeRoom(params) {
    if (typeof params != "string") return;
    this._store.commit(
      "session/setRooms",
      (this._store.state.session.rooms || []).filter((room) => room != params),
    );
    this._store.commit(
      "session/setRoomDetails",
      this._store.state.session.roomDetails.filter((room) => room.id != params),
    );
  }
}

function showStoreInputModal(store, { inputType, inputModal, inputData }) {
  return new Promise((resolve, reject) => {
    store.commit("session/setInputResolver", resolve);
    store.commit("session/setInputRejecter", reject);
    store.commit("session/setInputType", inputType);
    store.commit("session/setInputModal", inputModal);
    store.commit("session/setInputData", inputData);
    store.commit("toggleModal", "input");
  });
}

async function showRestoreAlert(store, message) {
  await showStoreInputModal(store, {
    inputType: "alert",
    inputModal: "text",
    inputData: {
      name: [message],
    },
  }).catch(() => {
    return null;
  });
}

async function restoreStoredSession(store, lobby, { notify = false } = {}) {
  if (typeof localStorage === "undefined") return;
  const storedSession = localStorage.getItem("session");
  if (!storedSession || !store.state.session.playerId) return;
  let sessionId = "";
  let wasSpectator = true;
  try {
    const parsed = JSON.parse(storedSession);
    wasSpectator = Array.isArray(parsed) ? !!parsed[0] : true;
    sessionId = Array.isArray(parsed) ? parsed[1] : "";
  } catch (e) {
    store.dispatch("resetRoomState");
    return;
  }
  if (!sessionId) return;
  const result = await lobby
    .validateSession({ roomCode: sessionId })
    .catch(() => ({ ok: false }));
  if (!result.ok) {
    if (result.reason === "rateLimited") {
      if (notify) await showRestoreAlert(store, RATE_LIMITED_MESSAGE);
      return;
    }
    if (result.reason === "notMember" && wasSpectator) {
      const password = store.state.session.savedRoomPasswords[sessionId] || "";
      const join = await lobby
        .joinRoom({
          profile: {
            name: store.state.session.playerName,
            gender: store.state.session.playerGender,
          },
          roomCode: sessionId,
          password,
        })
        .catch(() => ({ ok: false }));
      if (join.ok) {
        store.commit("session/setSpectator", true);
        store.commit("toggleGrimoire", false);
        store.commit("session/claimSeat", -1);
        store.commit("session/setSessionId", join.roomCode);
        if (notify) {
          await showRestoreAlert(
            store,
            "你已重新回到房间，但原座位可能已被清空。",
          );
        }
        return;
      }
      await showRestoreAlert(
        store,
        join.reason === "rateLimited"
          ? RATE_LIMITED_MESSAGE
          : join.reason === "password"
          ? "你已不在该房间中，保存的房间密码无效，请重新加入。"
          : "你已不在该房间中，请重新加入。",
      );
      store.dispatch("resetRoomState");
      return;
    }
    if (result.reason === "accountMissing") {
      store.commit("session/setPlayerId", "");
      store.commit("session/setPlayerSecret", "");
      await showRestoreAlert(store, "账户不存在，请重新进入房间。");
      store.dispatch("resetRoomState");
      return;
    }
    await showRestoreAlert(
      store,
      result.reason === "roomMissing"
        ? "房间已被解散或清理，请重新创建或加入房间。"
        : "你已经不属于该房间，请重新创建或加入房间。",
    );
    store.dispatch("resetRoomState");
    return;
  }
  store.commit("session/setSpectator", result.role !== "storyteller");
  if (result.role === "storyteller" && result.hostTakeoverCode) {
    store.commit("session/setHostTakeoverCode", result.hostTakeoverCode);
  }
  if (result.role !== "storyteller") store.commit("toggleGrimoire", false);
  store.commit("session/setSessionId", result.roomCode);
}

export default (store) => {
  // lobby
  const lobby = new LiveLobby(store);
  store.$liveLobby = lobby;
  if (window.location.pathname === "/") lobby.connect();
  // setup
  const session = new LiveSession(store);
  const handleResume = () => {
    if (document.visibilityState && document.visibilityState !== "visible") {
      return;
    }
    lobby.verifyConnectionOnResume();
    session.verifyConnectionOnResume();
    session.refreshSpectatorSession();
  };
  window.addEventListener("focus", handleResume);
  window.addEventListener("online", handleResume);
  window.addEventListener("pageshow", handleResume);
  document.addEventListener("visibilitychange", handleResume);

  // listen to mutations
  store.subscribe(({ type, payload }, state) => {
    switch (type) {
      case "session/setSessionId":
        if (state.session.sessionId) {
          session.connect(state.session.sessionId);
        } else {
          session.disconnect();
        }
        break;
      case "session/requestRoomListRefresh":
        lobby.refreshRooms();
        break;
      case "session/claimSeat":
        session.claimSeat(payload);
        break;
      case "session/distributeRoles":
        if (payload && !state.session.isReview) {
          session.distributeRoles();
        }
        break;
      case "session/distributeSeatRole":
        if (payload && payload.val && !state.session.isReview) {
          session.distributeSeatRole(payload);
        }
        break;
      case "session/distributeTypes":
        if (payload && !state.session.isReview) {
          session.distributeTypes();
        }
        break;
      case "session/distributeBluffs":
        if (payload && !state.session.isReview) {
          session.distributeBluffs(payload);
        }
        break;
      case "session/distributeEvilInfo":
        if (payload && !state.session.isReview) {
          session.distributeEvilInfo(payload);
        }
        break;
      case "session/distributeSeatTypeInfo":
        if (payload && payload.val && !state.session.isReview) {
          session.distributeSeatTypeInfo(payload);
        }
        break;
      case "session/distributeGrimoire":
        if (payload && !state.session.isReview) {
          session.distributeGrimoire(payload);
        }
        break;
      case "session/sendStorytellerMessage":
        if (payload && !state.session.isReview) {
          session.sendStorytellerMessage(payload);
        }
        break;
      case "session/requestSetReplyQuota":
        if (payload && !state.session.isReview) {
          session.requestSetReplyQuota(payload);
        }
        break;
      case "session/sendPlayerMessage":
        if (payload && !state.session.isReview) {
          session.sendPlayerMessage(payload);
        }
        break;
      case "session/clearDistributedPlayerInfo":
        session.clearDistributedPlayerInfo();
        break;
      case "session/startStorytelling":
      case "session/endStorytelling":
      case "session/setStorytelling":
      case "session/setInitialRoleIds":
      case "session/addInitialRoleSnapshot":
        session.sendHostHeartbeat();
        session.sendGamestate();
        break;
      case "session/nomination":
      case "session/setNomination":
        session.nomination(payload);
        break;
      case "session/setVoteInProgress":
        session.setVoteInProgress(payload);
        break;
      case "session/startVoteReady":
      case "session/clearVoteReady":
        if (!session._isSpectator) {
          session.sendVoteReadyState();
        }
        break;
      case "session/voteReady":
        if (session._isSpectator) {
          session.sendVoteReady(payload);
        } else {
          session.sendVoteReadyState();
        }
        break;
      case "session/voteReadyDismissed":
        if (session._isSpectator) {
          session.sendVoteReadyDismissed(payload);
        } else {
          session.sendVoteReadyState();
        }
        break;
      case "session/voteSync":
        session.vote(payload);
        break;
      case "session/clearVotes":
        session.clearVotes();
        break;
      case "session/lockVote":
        session.lockVote();
        break;
      case "session/setVotingSpeed":
        session.setVotingSpeed(payload);
        break;
      case "session/clearVoteHistory":
        session.clearVoteHistory();
        break;
      case "session/setVoteHistoryAllowed":
        session.setVoteHistoryAllowed();
        break;
      case "session/markNomination":
      case "session/clearNominationNominator":
      case "session/clearNominationNominee":
      case "session/setNominationMarks":
      case "session/clearNominationMarks":
        session.setNominationMarks();
        break;
      case "setPhaseIndex":
      case "nextPhase":
      case "previousPhase":
        session.setPhaseIndex();
        break;
      case "session/setPlayerName":
        if (!session._isSpectator) {
          session._store.commit("players/setStorytellerFabled", {
            name: payload,
          });
        }
        session.sendHostHeartbeat();
        session.sendStorytellerName();
        break;
      case "session/updatePlayerAvatar":
        if (!session._isSpectator) {
          session._store.commit("players/setFabled", {
            fabled: state.players.fabled,
            stName: state.session.playerName,
            stImage: state.session.playerAvatar,
          });
        }
        session.sendHostHeartbeat();
        break;
      case "toggleNight":
        session.setPhaseIndex();
        break;
      case "setEdition":
        session.sendEdition();
        break;
      case "setStates":
        session.sendStates();
        break;
      case "setTeamsNames":
        session.sendTeamsNames();
        break;
      case "setFirstNight":
        session.sendFirstNight();
        break;
      case "setOtherNight":
        session.sendOtherNight();
        break;
      case "players/setFabled":
      case "players/setStorytellerFabled":
        session.sendFabled();
        break;
      case "session/setMarkedPlayer":
        session.setMarked(payload);
        break;
      case "players/swap":
        session.swapPlayer(payload);
        break;
      case "players/move":
        session.movePlayer(payload);
        break;
      case "players/remove":
        session.sendHostHeartbeat();
        session.removePlayer(payload);
        break;
      case "players/set":
      case "players/clear":
      case "players/add":
        session.sendHostHeartbeat();
        session.sendGamestate("", true);
        break;
      case "players/update":
        if (payload.property === "pronouns") {
          session.sendPlayerPronouns(payload);
        } else {
          session.sendPlayer(payload);
        }
        break;
      case "players/empty":
        session.emptyPlayer(payload);
        break;
      case "session/setTimer":
        session.setTimer(payload);
        break;
      case "session/startTimer":
        session.startTimer(payload);
        break;
      case "session/stopTimer":
        session.stopTimer(payload);
        break;
      case "session/setPlayerAvatar":
        if (!session._isSpectator) {
          session._store.commit("players/setFabled", {
            fabled: state.players.fabled,
            stName: state.session.playerName,
            stImage: state.session.playerAvatar,
          });
        }
        session.uploadAvatar(payload);
        break;
      case "session/requestDefaultAvatar":
        session.requestDefaultAvatar(payload);
        break;
      case "session/requestAvatarCleanup":
        session.clearUploadedAvatar();
        break;
      case "session/setSecretVote":
        session.setSecretVote(payload);
        break;
      case "session/setUseOldOrder":
        session.setUseOldOrder(payload);
        break;
      case "session/setUseOldRole":
        session.setUseOldRole(payload);
        break;
      case "session/setIsReview":
        session.setIsReview(payload);
        if (payload) {
          session.distributeGrimoire({ all: true });
          session.sendReviewDetails();
        }
        break;
      case "session/startReview":
        session.setIsReview(true);
        session.distributeGrimoire({ all: true });
        session.sendReviewDetails();
        break;
      // case "session/setBootlegger":
      //   session.setBootlegger(payload);
      //   break;
      case "session/setIsRole":
        session.setIsRole(payload);
        break;
    }
    if (
      !state.session.isSpectator &&
      state.session.sessionId &&
      (type.startsWith("players/") ||
        [
          "setEdition",
          "setCustomRoles",
          "setStates",
          "setTeamsNames",
          "setFirstNight",
          "setOtherNight",
          "setPhaseIndex",
          "nextPhase",
          "previousPhase",
          "toggleNight",
          "session/startStorytelling",
          "session/endStorytelling",
          "session/setStorytelling",
          "session/setIsReview",
          "session/startReview",
          "session/setInitialRoleIds",
          "session/addInitialRoleSnapshot",
          "session/clearDistributedPlayerInfo",
          "session/nomination",
          "session/setNomination",
          "session/voteSync",
          "session/clearVotes",
          "session/lockVote",
          "session/setMarkedPlayer",
          "session/setSecretVote",
          "session/setVoteHistoryAllowed",
          "session/clearVoteHistory",
          "session/markNomination",
          "session/clearNominationNominator",
          "session/clearNominationNominee",
          "session/setNominationMarks",
          "session/clearNominationMarks",
          "session/setBootlegger",
          "session/setTimer",
          "session/setUseOldOrder",
          "session/setUseOldRole",
          "session/initializeGrimoireHistory",
          "session/appendGrimoireHistoryEvents",
          "session/removeGrimoireHistoryEvent",
        ].includes(type))
    ) {
      session.scheduleHostSnapshot();
    }
  });
  restoreStoredSession(store, lobby);
};
