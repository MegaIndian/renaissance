Pod::Spec.new do |s|
  s.name           = 'RenaissanceCrossfade'
  s.version        = '0.0.1'
  s.summary        = 'Plays the end of the outgoing song beside react-native-track-player for a crossfade (F32).'
  s.description    = s.summary
  s.license        = 'GPL-3.0-or-later'
  s.author         = 'Renaissance'
  s.homepage       = 'https://github.com/MegaIndian/renaissance'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/MegaIndian/renaissance.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
