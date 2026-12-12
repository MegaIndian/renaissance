Pod::Spec.new do |s|
  s.name           = 'RenaissanceCarPlay'
  s.version        = '0.0.1'
  s.summary        = 'CarPlay audio app templates for Renaissance, driven from JavaScript (F52).'
  s.description    = s.summary
  s.license        = 'GPL-3.0-or-later'
  s.author         = 'Renaissance'
  s.homepage       = 'https://github.com/MegaIndian/renaissance'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/MegaIndian/renaissance.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'CarPlay', 'MediaPlayer'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
