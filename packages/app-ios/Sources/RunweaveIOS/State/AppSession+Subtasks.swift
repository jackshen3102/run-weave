import Foundation

enum TerminalSubtaskCloseOutcome: Equatable {
  case closed(CloseTerminalSessionResponse)
  case childrenChanged([CloseTerminalSessionChildSummary])
  case alreadyDeleted
}

extension AppSession {
  func syncSubtaskAttentionIDs() {
    let ids = subtasks.attentionCandidateIDs(
      overview: overview,
      attentionSlots: attentionSnapshot?.slots ?? []
    )
    attentionRetention.observeSubtaskAttentionIDs(ids)
  }

  func prepareCloseChildren(forParent parentID: String) async -> [CloseTerminalSessionChildSummary] {
    if !subtasks.hasLoaded {
      _ = try? await subtasks.refreshForParent(parentID, session: self)
    }
    return subtasks.liveChildren(forParent: parentID, overview: overview)
  }

  func closeTerminalWithSubtasks(
    id: String,
    action: String,
    expectedChildren: [ExpectedChildSubtaskSnapshot]
  ) async throws -> TerminalSubtaskCloseOutcome {
    guard canEditTerminal(id), let api else { throw APIError.offline }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }

    do {
      let response = try await TerminalTaskService(api: api).closeParentSession(
        terminalID: id,
        childSubtasks: action,
        expectedChildren: expectedChildren
      )
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      await handleClosedSessions(response.closedSessionIds.isEmpty ? [id] : response.closedSessionIds)
      return .closed(response)
    } catch {
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      if let failure = error as? TerminalTaskFailure {
        if failure.isChildSubtasksChanged {
          subtasks.scheduleRefresh(session: self, immediate: true)
          return .childrenChanged(failure.currentChildren ?? [])
        }
        if failure.isSessionNotFound {
          await handleClosedSessions([id])
          return .alreadyDeleted
        }
      }
      if let unsupported = unsupportedCloseRoute(error) {
        if expectedChildren.isEmpty {
          if let liveChildren = await probeLiveChildrenBeforeLegacyDelete(parentID: id),
            !liveChildren.isEmpty
          {
            return .childrenChanged(liveChildren)
          }
          do {
            try await api.deleteTerminal(id: id)
            guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
            await handleClosedSessions([id])
            return .closed(CloseTerminalSessionResponse(closedSessionIds: [id], unboundTaskIds: []))
          } catch APIError.http(404) {
            guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
            await handleClosedSessions([id])
            return .alreadyDeleted
          } catch {
            if epoch == generation, !Task.isCancelled {
              await handle(error, epoch: epoch, reportFailure: false)
            }
            throw error
          }
        }
        throw TerminalTaskFailure(
          statusCode: unsupported.statusCode,
          code: unsupported.code,
          message: "当前连接的后端版本暂不支持父子终端联动关闭，请升级后端后重试，或先手动处理子终端。",
          currentChildren: nil
        )
      }
      if error is TerminalTaskFailure {
        throw error
      }
      await handle(error, epoch: epoch, reportFailure: false)
      throw error
    }
  }

  private func unsupportedCloseRoute(_ error: Error) -> (statusCode: Int, code: String?)? {
    if let failure = error as? TerminalTaskFailure, failure.isUnsupportedCloseRoute {
      return (failure.statusCode, failure.code)
    }
    // Express returns an HTML 404 (or 405/501) when POST /session/:id/close is absent on older backends;
    // APIClient surfaces non-JSON responses as APIError.http(status).
    if case APIError.http(let status) = error, status == 404 || status == 405 || status == 501 {
      return (status, nil)
    }
    return nil
  }

  private func probeLiveChildrenBeforeLegacyDelete(
    parentID: String
  ) async -> [CloseTerminalSessionChildSummary]? {
    guard (try? await subtasks.refreshForParent(parentID, session: self)) != nil else {
      return nil
    }
    return subtasks.liveChildren(forParent: parentID, overview: overview)
  }

  func handleClosedSessions(_ closedIDs: [String]) async {
    let unique = Set(closedIDs)
    guard !unique.isEmpty else { return }
    for sessionID in unique {
      setDraft("", terminalID: sessionID)
      attachmentDrafts.clear(terminalID: sessionID)
      agentSettingsCache.remove(scope: connection?.scope, terminalID: sessionID)
      panelWorkspaces.remove(scope: connection?.scope, terminalID: sessionID)
      clearBellMarker(sessionID)
    }
    subtasks.removeSessions(unique)
    invalidateOverviewForReload()
    overview?.sessions.removeAll { unique.contains($0.id) }
    if let openID = terminal?.id, unique.contains(openID) {
      closeTerminal()
    }
    await reload()
    subtasks.scheduleRefresh(session: self, immediate: true)
  }
}
