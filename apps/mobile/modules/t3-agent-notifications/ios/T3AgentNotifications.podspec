Pod::Spec.new do |s|
  s.name           = 'T3AgentNotifications'
  s.version        = '1.0.0'
  s.summary        = 'Native notification dismissal for T3 Code mobile.'
  s.description    = 'Handles silent APNs dismissal pushes for delivered agent notifications on iOS.'
  s.author         = 'T3 Tools'
  s.homepage       = 'https://t3tools.com'
  s.platforms      = {
    :ios => '16.4',
  }
  s.source         = { :path => '.' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = "**/*.{h,m,mm,swift}"
end
