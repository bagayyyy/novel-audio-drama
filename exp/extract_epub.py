"""把 EPUB 拆成一章一个 UTF-8 txt（只取正文，跳过图片/样式/版权页）。

用法：python exp/extract_epub.py <book.epub> <输出目录>
- 章节顺序按 OPF 的 spine；每章对应一个 xhtml/html。
- 正文转纯文本：保留段落换行，去掉 ruby 注音、页眉页脚脚本与样式。
- 输出 <输出目录>/NNN.txt，章节标题（<h1>/<h2>/<title>）作为首行。
"""
import re
import sys
import zipfile
from pathlib import Path

from lxml import etree, html as lxml_html

NS = {
    'opf': 'http://www.idpf.org/2007/opf',
    'dc': 'http://purl.org/dc/elements/1.1/',
}


def read_opf(zf):
    opf_name = next(n for n in zf.namelist() if n.lower().endswith('.opf'))
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    root = etree.fromstring(zf.read(opf_name), parser=parser)
    base = opf_name.rsplit('/', 1)[0] if '/' in opf_name else ''
    manifest = {}
    for item in root.iter('{%s}item' % NS['opf']):
        manifest[item.get('id')] = item.get('href')
    spine = [manifest[ref.get('idref')] for ref in root.iter('{%s}itemref' % NS['opf'])]
    return base, spine, root


def resolve(base, href):
    href = href.split('#', 1)[0]
    return f'{base}/{href}' if base else href


def to_text(markup):
    # XHTML 带 XML 编码声明，lxml 只接受 bytes，这里直接传原始字节。
    doc = lxml_html.fromstring(markup)
    for bad in doc.xpath('//script|//style|//rt|//rp|//head'):
        bad.getparent().remove(bad)
    body = doc.find('body')
    root = body if body is not None else doc
    lines = []
    for node in root.iter():
        if node.tag in ('p', 'h1', 'h2', 'h3', 'h4', 'div', 'li', 'blockquote', 'br'):
            if node.tag == 'br':
                continue
            text = ''.join(node.itertext())
            text = re.sub(r'[\u3000\xa0]+', ' ', text).strip()
            if text:
                lines.append(text)
    if not lines:
        text = re.sub(r'\n{3,}', '\n\n', ''.join(root.itertext()))
        lines = [line.strip() for line in text.split('\n') if line.strip()]
    return lines


def main():
    epub, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(epub) as zf:
        base, spine, root = read_opf(zf)
        title = root.findtext('.//{%s}title' % NS['dc']) or epub.stem
        index = []
        for order, href in enumerate(spine, start=1):
            name = resolve(base, href)
            try:
                markup = zf.read(name)
            except KeyError:
                index.append({'order': order, 'file': name, 'error': 'missing'})
                continue
            lines = to_text(markup)
            text = '\n'.join(lines)
            if len(text) < 400:
                index.append({'order': order, 'file': name, 'chars': len(text), 'skipped': 'too short'})
                continue
            target = out / f'{len([i for i in index if "chars" in i and "skipped" not in i]) + 1:03d}.txt'
            target.write_text(text + '\n', encoding='utf-8')
            index.append({'order': order, 'file': name, 'chars': len(text), 'out': target.name, 'head': lines[0][:60]})
    kept = [i for i in index if 'out' in i]
    print(f'书名：{title}')
    print(f'章节：{len(kept)} 章，共 {sum(i["chars"] for i in kept)} 字')
    for item in index:
        if 'out' in item:
            print(f'  {item["out"]}  {item["chars"]:>6} 字  {item["head"]}')
        else:
            print(f'  (跳过) {item["file"]}  {item.get("chars", item.get("error"))}')


if __name__ == '__main__':
    main()
