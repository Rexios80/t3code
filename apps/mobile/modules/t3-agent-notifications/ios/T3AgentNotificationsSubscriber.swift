import ExpoModulesCore
import UIKit
import UserNotifications

public final class T3AgentNotificationsSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard
      let action = userInfo["t3_action"] as? String,
      action == "dismiss_notifications"
    else {
      completionHandler(.noData)
      return
    }
    let environmentId = userInfo["environmentId"] as? String
    let threadId = userInfo["threadId"] as? String
    let threadIdentifier = userInfo["threadIdentifier"] as? String
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { notifications in
      let ids = notifications.compactMap { notification -> String? in
        let content = notification.request.content
        let matchesThreadId =
          threadIdentifier != nil && !threadIdentifier!.isEmpty
          && content.threadIdentifier == threadIdentifier
        let body = content.userInfo["body"] as? [AnyHashable: Any]
        let matchesBody =
          environmentId != nil && threadId != nil
          && (body?["environmentId"] as? String) == environmentId
          && (body?["threadId"] as? String) == threadId
        return (matchesThreadId || matchesBody) ? notification.request.identifier : nil
      }
      if !ids.isEmpty {
        center.removeDeliveredNotifications(withIdentifiers: ids)
      }
      completionHandler(ids.isEmpty ? .noData : .newData)
    }
  }
}
