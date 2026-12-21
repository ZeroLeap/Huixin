// Markdown 渲染：用 markdown 包解析成语法树，再画成 Flutter 组件。
// 支持标题、段落、列表、引用、分隔线、表格、粗体、斜体、删除线、行内代码、链接文字、代码块（等宽、横向滚动、复制）。
// 不加载图片和远程资源；链接只显示文字与地址，不自动打开。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:markdown/markdown.dart' as md;

import 'icons.dart';
import 'tokens.dart';
import 'widgets.dart';

class MarkdownView extends StatelessWidget {
  const MarkdownView(this.source, {super.key, this.fontSize = MhType.fsLg});
  final String source;
  final double fontSize;

  @override
  Widget build(BuildContext context) {
    final doc = md.Document(extensionSet: md.ExtensionSet.gitHubFlavored, encodeHtml: false);
    final nodes = doc.parse(source.replaceAll('\r\n', '\n'));
    final r = _Renderer(context, fontSize);
    return SelectionArea(
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: r.blocks(nodes)),
    );
  }
}

class _Renderer {
  _Renderer(this.context, this.fontSize) : c = context.mh;
  final BuildContext context;
  final double fontSize;
  final MhColors c;

  TextStyle get base => TextStyle(fontSize: fontSize, height: 1.7, color: c.text1);
  TextStyle get mono => TextStyle(fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback, fontSize: fontSize - 2.5, height: 1.55, color: c.text1);

  List<Widget> blocks(List<md.Node> nodes, {int depth = 0}) {
    final out = <Widget>[];
    for (final n in nodes) {
      final w = block(n, depth: depth);
      if (w == null) continue;
      if (out.isNotEmpty) out.add(SizedBox(height: _gapBefore(n)));
      out.add(w);
    }
    return out;
  }

  double _gapBefore(md.Node n) {
    if (n is md.Element && (n.tag == 'h1' || n.tag == 'h2')) return 18;
    if (n is md.Element && n.tag == 'h3') return 14;
    return 10;
  }

  Widget? block(md.Node n, {int depth = 0}) {
    if (n is md.Text) {
      final t = n.text.trim();
      return t.isEmpty ? null : Text.rich(TextSpan(text: t, style: base));
    }
    if (n is! md.Element) return null;
    switch (n.tag) {
      case 'p':
        return Text.rich(TextSpan(children: inlines(n.children ?? const [], base)));
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        final size = switch (n.tag) { 'h1' => fontSize + 5, 'h2' => fontSize + 3, 'h3' => fontSize + 1, _ => fontSize };
        final style = base.copyWith(fontSize: size, fontWeight: FontWeight.w600, height: 1.45);
        return Text.rich(TextSpan(children: inlines(n.children ?? const [], style)));
      case 'pre':
        final code = n.children?.firstOrNull;
        var text = code is md.Element ? code.textContent : n.textContent;
        var lang = '';
        if (code is md.Element) {
          final cls = code.attributes['class'] ?? '';
          if (cls.startsWith('language-')) lang = cls.substring(9);
        }
        if (text.endsWith('\n')) text = text.substring(0, text.length - 1);
        return CodeBlock(code: text, language: lang, fontSize: fontSize - 2.5);
      case 'blockquote':
        return Container(
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
          decoration: BoxDecoration(color: c.fillHover, borderRadius: BorderRadius.circular(10)),
          child: DefaultTextStyle.merge(
            style: TextStyle(color: c.text2),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: blocks(n.children ?? const [], depth: depth)),
          ),
        );
      case 'hr':
        return Padding(padding: const EdgeInsets.symmetric(vertical: 6), child: Divider(height: 1, color: c.line));
      case 'ul':
      case 'ol':
        return _list(n, depth);
      case 'table':
        return _table(n);
      default:
        final children = n.children ?? const [];
        if (children.isEmpty) return null;
        return Text.rich(TextSpan(children: inlines(children, base)));
    }
  }

  Widget _list(md.Element n, int depth) {
    final ordered = n.tag == 'ol';
    final start = int.tryParse(n.attributes['start'] ?? '') ?? 1;
    final items = (n.children ?? const []).whereType<md.Element>().where((e) => e.tag == 'li').toList();
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (var i = 0; i < items.length; i++)
        Padding(
          padding: EdgeInsets.only(top: i == 0 ? 0 : 4),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(
              width: ordered ? 24 : 18,
              child: _bullet(items[i], ordered, start + i, depth),
            ),
            Expanded(child: _listItem(items[i], depth)),
          ]),
        ),
    ]);
  }

  Widget _bullet(md.Element li, bool ordered, int index, int depth) {
    final checkbox = (li.children ?? const []).whereType<md.Element>().where((e) => e.tag == 'input').firstOrNull;
    if (checkbox != null) {
      final checked = checkbox.attributes['checked'] != null;
      return Padding(
        padding: EdgeInsets.only(top: fontSize * .42),
        child: Container(
          width: 14,
          height: 14,
          decoration: BoxDecoration(
            color: checked ? c.primary : Colors.transparent,
            borderRadius: BorderRadius.circular(4),
            border: Border.all(color: checked ? c.primary : c.lineStrong, width: 1.2),
          ),
          child: checked ? MhIcon('check', size: 12, color: c.onPrimary, weight: 1.3) : null,
        ),
      );
    }
    if (ordered) {
      return Text('$index.', style: base.copyWith(color: c.text3, fontFeatures: const [FontFeature.tabularFigures()]));
    }
    return Padding(
      padding: EdgeInsets.only(top: fontSize * .72, left: 4),
      child: Container(
        width: 5,
        height: 5,
        decoration: BoxDecoration(
          color: depth == 0 ? c.text2 : Colors.transparent,
          shape: BoxShape.circle,
          border: depth == 0 ? null : Border.all(color: c.text3, width: 1),
        ),
      ),
    );
  }

  Widget _listItem(md.Element li, int depth) {
    final children = (li.children ?? const []).where((e) => !(e is md.Element && e.tag == 'input')).toList();
    final hasBlock = children.any((e) => e is md.Element && const {'p', 'ul', 'ol', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'table'}.contains(e.tag));
    if (!hasBlock) return Text.rich(TextSpan(children: inlines(children, base)));
    final out = <Widget>[];
    final inlineBuf = <md.Node>[];
    void flush() {
      if (inlineBuf.isEmpty) return;
      out.add(Text.rich(TextSpan(children: inlines(List.of(inlineBuf), base))));
      inlineBuf.clear();
    }

    for (final e in children) {
      if (e is md.Element && (e.tag == 'ul' || e.tag == 'ol')) {
        flush();
        out.add(Padding(padding: const EdgeInsets.only(top: 4), child: _list(e, depth + 1)));
      } else if (e is md.Element && const {'p', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'table'}.contains(e.tag)) {
        flush();
        final w = block(e, depth: depth + 1);
        if (w != null) {
          if (out.isNotEmpty) out.add(const SizedBox(height: 6));
          out.add(w);
        }
      } else {
        inlineBuf.add(e);
      }
    }
    flush();
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: out);
  }

  Widget _table(md.Element n) {
    final rows = <List<md.Element>>[];
    var headerRows = 0;
    for (final section in (n.children ?? const []).whereType<md.Element>()) {
      for (final tr in (section.children ?? const []).whereType<md.Element>().where((e) => e.tag == 'tr')) {
        rows.add((tr.children ?? const []).whereType<md.Element>().toList());
        if (section.tag == 'thead') headerRows++;
      }
    }
    if (rows.isEmpty) return const SizedBox.shrink();
    final cols = rows.map((r) => r.length).reduce((a, b) => a > b ? a : b);
    final small = base.copyWith(fontSize: fontSize - 1.5, height: 1.5);
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Container(
        decoration: BoxDecoration(border: Border.all(color: c.line), borderRadius: BorderRadius.circular(10)),
        clipBehavior: Clip.antiAlias,
        child: Table(
          defaultColumnWidth: const IntrinsicColumnWidth(),
          border: TableBorder(horizontalInside: BorderSide(color: c.line), verticalInside: BorderSide(color: c.line)),
          children: [
            for (var r = 0; r < rows.length; r++)
              TableRow(
                decoration: BoxDecoration(color: r < headerRows ? c.fillHover : null),
                children: [
                  for (var i = 0; i < cols; i++)
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 260),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                        child: i < rows[r].length
                            ? Text.rich(TextSpan(
                                children: inlines(rows[r][i].children ?? const [],
                                    r < headerRows ? small.copyWith(fontWeight: FontWeight.w600) : small)))
                            : const SizedBox.shrink(),
                      ),
                    ),
                ],
              ),
          ],
        ),
      ),
    );
  }

  List<InlineSpan> inlines(List<md.Node> nodes, TextStyle style) {
    final out = <InlineSpan>[];
    for (final n in nodes) {
      if (n is md.Text) {
        out.add(TextSpan(text: _unescape(n.text), style: style));
        continue;
      }
      if (n is! md.Element) continue;
      final kids = n.children ?? const [];
      switch (n.tag) {
        case 'strong':
          out.addAll(inlines(kids, style.copyWith(fontWeight: FontWeight.w600)));
        case 'em':
          out.addAll(inlines(kids, style.copyWith(fontStyle: FontStyle.italic)));
        case 'del':
          out.addAll(inlines(kids, style.copyWith(decoration: TextDecoration.lineThrough, color: c.text3)));
        case 'code':
          out.add(TextSpan(
            text: _unescape(n.textContent),
            style: mono.copyWith(
              fontSize: (style.fontSize ?? fontSize) - 1.5,
              backgroundColor: c.fillStrong,
              color: c.text1,
            ),
          ));
        case 'a':
          out.addAll(inlines(kids, style.copyWith(color: c.accentText, decoration: TextDecoration.underline, decorationColor: c.accentText.withValues(alpha: .35))));
        case 'br':
          out.add(TextSpan(text: '\n', style: style));
        case 'img':
          out.add(TextSpan(text: '[图片 ${n.attributes['alt'] ?? ''}]', style: style.copyWith(color: c.text3)));
        default:
          out.addAll(inlines(kids, style));
      }
    }
    return out;
  }

  String _unescape(String s) => s
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'");
}

/// 代码块：等宽字体、横向滚动、顶部语言名与复制按钮。
class CodeBlock extends StatefulWidget {
  const CodeBlock({super.key, required this.code, this.language = '', this.fontSize = 13.5, this.maxHeight});
  final String code;
  final String language;
  final double fontSize;
  final double? maxHeight;
  @override
  State<CodeBlock> createState() => _CodeBlockState();
}

class _CodeBlockState extends State<CodeBlock> {
  bool _copied = false;
  @override
  Widget build(BuildContext context) {
    final c = context.mh;
    Widget body = SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(14, 2, 14, 12),
      child: SelectableText(
        widget.code,
        style: TextStyle(fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback, fontSize: widget.fontSize, height: 1.55, color: c.text1),
      ),
    );
    if (widget.maxHeight != null) {
      body = ConstrainedBox(constraints: BoxConstraints(maxHeight: widget.maxHeight!), child: SingleChildScrollView(child: body));
    }
    return Container(
      decoration: BoxDecoration(
        color: c.isDark ? c.inset : c.sunken.withValues(alpha: .7),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.line, width: .6),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        SizedBox(
          height: 36,
          child: Row(children: [
            const SizedBox(width: 14),
            Expanded(
              child: Text(widget.language.isEmpty ? '代码' : widget.language,
                  style: TextStyle(fontSize: MhType.fs2xs, color: c.text3, fontFamily: MhType.mono, fontFamilyFallback: MhType.monoFallback)),
            ),
            Pressable(
              semanticLabel: _copied ? '已复制' : '复制代码',
              onTap: () async {
                await Clipboard.setData(ClipboardData(text: widget.code));
                if (!mounted) return;
                setState(() => _copied = true);
                Future.delayed(const Duration(milliseconds: 1600), () {
                  if (mounted) setState(() => _copied = false);
                });
              },
              child: Container(
                height: 36,
                constraints: const BoxConstraints(minWidth: 44),
                padding: const EdgeInsets.symmetric(horizontal: 12),
                alignment: Alignment.center,
                child: Row(mainAxisSize: MainAxisSize.min, children: [
                  MhIcon(_copied ? 'check' : 'copy', size: 14, color: _copied ? c.okText : c.text3),
                  const SizedBox(width: 5),
                  Text(_copied ? '已复制' : '复制', style: TextStyle(fontSize: MhType.fs2xs, color: _copied ? c.okText : c.text3)),
                ]),
              ),
            ),
          ]),
        ),
        body,
      ]),
    );
  }
}
