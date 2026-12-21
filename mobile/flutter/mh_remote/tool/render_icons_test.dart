// 用与界面相同的彗心路径生成启动图标。
//
// 运行：flutter test tool/render_icons_test.dart
// 输出：Android mipmap（传统方形圆角 + 自适应前景层）、iOS AppIcon、previews 里的 1024 预览。

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/painting.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mh_remote/ui/icon_data.dart';
import 'package:path_drawing/path_drawing.dart';

const ink = Color(0xFF141413);
const accent = Color(0xFF2A78D6);

/// 画一张 size 像素的图标。
/// rounded：传统图标的圆角底；full：iOS 要求无透明满底；foreground：自适应图标前景（透明底，字标在 66% 安全区内）。
Future<List<int>> render(int size, {String mode = 'rounded'}) async {
  final recorder = ui.PictureRecorder();
  final canvas = Canvas(recorder);
  final s = size.toDouble();
  if (mode == 'rounded') {
    canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromLTWH(0, 0, s, s), Radius.circular(s * .225)), Paint()..color = ink);
  } else if (mode == 'full') {
    canvas.drawRect(Rect.fromLTWH(0, 0, s, s), Paint()..color = ink);
  }
  // 双轨彗尾的外轮廓位于 32 单位画布内部，自适应前景另留系统裁切区域。
  final markSize = s * (mode == 'foreground' ? .54 : .76);
  final scale = markSize / kHuixinMark.viewBox;
  canvas.save();
  canvas.translate((s - markSize) / 2, (s - markSize) / 2 + markSize * .02);
  canvas.scale(scale);
  for (final (part, color) in [
    (kHuixinMark.parts.first, const Color(0xE0FFFFFF)),
    (kHuixinTail, accent),
    (kHuixinStar, const Color(0xFFFFFFFF)),
    (kHuixinCore, accent),
  ]) {
    canvas.drawPath(parseSvgPathData(part.d), Paint()..color = color..isAntiAlias = true);
  }
  canvas.restore();
  final image = await recorder.endRecording().toImage(size, size);
  final data = await image.toByteData(format: ui.ImageByteFormat.png);
  image.dispose();
  return data!.buffer.asUint8List();
}

void write(String path, List<int> bytes) {
  File(path)
    ..createSync(recursive: true)
    ..writeAsBytesSync(bytes);
}

void main() {
  test('生成图标', () async {
    final root = Directory.current.path;
    const android = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192};
    const foreground = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432};
    for (final e in android.entries) {
      write('$root/android/app/src/main/res/mipmap-${e.key}/ic_launcher.png', await render(e.value));
      write('$root/android/app/src/main/res/mipmap-${e.key}/ic_launcher_foreground.png', await render(foreground[e.key]!, mode: 'foreground'));
    }
    const ios = {
      'Icon-App-20x20@1x.png': 20, 'Icon-App-20x20@2x.png': 40, 'Icon-App-20x20@3x.png': 60,
      'Icon-App-29x29@1x.png': 29, 'Icon-App-29x29@2x.png': 58, 'Icon-App-29x29@3x.png': 87,
      'Icon-App-40x40@1x.png': 40, 'Icon-App-40x40@2x.png': 80, 'Icon-App-40x40@3x.png': 120,
      'Icon-App-60x60@2x.png': 120, 'Icon-App-60x60@3x.png': 180,
      'Icon-App-76x76@1x.png': 76, 'Icon-App-76x76@2x.png': 152, 'Icon-App-83.5x83.5@2x.png': 167,
      'Icon-App-1024x1024@1x.png': 1024,
    };
    for (final e in ios.entries) {
      write('$root/ios/Runner/Assets.xcassets/AppIcon.appiconset/${e.key}', await render(e.value, mode: 'full'));
    }
    final previews = Platform.environment['MH_SHOTS_DIR'] ?? '$root/../../../previews/flutter';
    write('$previews/app-icon-1024.png', await render(1024));
  });
}
