#!/usr/bin/env python3
"""Build a channel layout locally, plus an editable HTML ZIP for Canva import."""
import argparse
import base64
import html
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory

from kit import Brand

CANVASES = ([1280, 720], [1080, 1920])   # long video, Short


def canvas(layout):
    return layout.get('canvas', CANVASES[0])


def page(layout, root, brand, fields, assets):
    esc = html.escape
    W, H = canvas(layout)
    html_parts, svg = [], []
    names = {node['slot'] for node in layout['layers'] if 'slot' in node}
    if fields.keys() - names:
        raise ValueError(f'Unknown slots {fields.keys() - names}. Available: {sorted(names)}')
    for node in layout['layers']:
        if 'box' in node:
            x, y, w, h = node['box']
            pos = f'position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{h}px;'
            box = f'x="{x}" y="{y}" width="{w}" height="{h}"'
            if 'file' in node:
                path = Path(fields[node['slot']]) if node['slot'] in fields else root / node['file']
                raw = path.read_bytes()
                if raw.startswith(b'\xff\xd8\xff'):
                    kind = 'jpeg'
                elif raw.startswith(b'\x89PNG\r\n\x1a\n'):
                    kind = 'png'
                else:
                    raise ValueError(f'Use a JPEG or PNG still for {path}')
                name = f'photo-{len(assets)+1}.{kind}'
                assets[name] = raw
                uri = base64.b64encode(raw).decode()
                html_parts.append(f'<img src="{name}" width="{w}" height="{h}" style="{pos}display:block;object-fit:cover">')
                svg.append(f'<image {box} preserveAspectRatio="xMidYMid slice" href="data:image/{kind};base64,{uri}"/>')
            else:
                col = esc(node['color'])
                html_parts.append(f'<div style="{pos}background-color:{col}"></div>')
                svg.append(f'<rect {box} fill="{col}"/>')
            continue
        text = fields.get(node['slot'], node['text'])
        if "\n" in text or "\r" in text:
            raise ValueError(f"Use one line per slot: {node['slot']}")
        if not text:
            continue
        x,y,w = node['x'],node['y'],node['w']
        z = node['size']
        weight = 700 if node['bold'] else 400
        style = 'italic' if node['italic'] else 'normal'
        col, font = esc(node['color']), esc(brand.f[node['font']])
        tracking = node['k']/z
        size = brand.fit([(text,node['italic'])],node['font'],z,w*.96,tracking,weight)
        if size < z*.74:
            raise ValueError(f"Shorten {node['slot']} to fit {w}px")
        value = esc(text)
        k = round(tracking*size,2)
        height = round(size * 1.16)
        if y + height > H:
            raise ValueError(f"Outside {W}x{H} canvas: {node['slot']}")
        css = (f'position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{height}px;'
               f'font-family:{font},sans-serif;font-size:{size}px;font-weight:{weight};font-style:{style};'
               f'letter-spacing:{k}px;color:{col};white-space:nowrap;line-height:1.04')
        html_parts.append(f'<div style="{css}">{value}</div>')
        svg.append(f'<text x="{x}" y="{y+.85*size}" font-size="{size}" font-weight="{weight}" font-family="{font}" '
                   f'font-style="{style}" letter-spacing="{k}" fill="{col}">{value}</text>')
    bg = esc(layout['bg'])
    title = esc(layout['title'])
    section = (f'<section data-document-role="page" data-label="{title}" style="position:relative;width:{W}px;'
               f'height:{H}px;overflow:hidden;background-color:{bg}">{"".join(html_parts)}</section>')
    proof = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}">'
             f'<rect width="{W}" height="{H}" fill="{bg}"/>{"".join(svg)}</svg>')
    return section, proof


def validate(layout, brand):
    """Check page limits before rendering. Inputs are channel-controlled layout specs."""
    if not isinstance(layout.get('title'), str) or not layout['title'].strip():
        raise ValueError('Expected a non-empty page title')
    if not isinstance(layout.get('layers'), list) or not layout['layers']:
        raise ValueError('Expected a non-empty list of layers')
    if canvas(layout) not in CANVASES:
        raise ValueError('Expected canvas [1280,720] or [1080,1920] for a Short')
    W, H = canvas(layout)
    for color in [layout['bg']] + [n['color'] for n in layout['layers'] if 'color' in n]:
        if not re.fullmatch(r'#[0-9a-fA-F]{6}', color):
            raise ValueError('Expected #RRGGBB colour')
    for n in layout['layers']:
        if 'box' in n:
            x,y,w,h = n['box']
        else:
            x,y,w,h = n['x'],n['y'],n['w'],n['size']
            if n['font'] not in brand.f:
                raise ValueError('Use a brand font role')
        if not all(type(v) is int for v in (x,y,w,h)) or min(x,y)<0 or min(w,h)<1 or x+w>W or y+h>H:
            raise ValueError(f'Outside {W}x{H} canvas: {x}, {y}, {w}, {h}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('brand',type=Path)
    parser.add_argument('out',type=Path,help='New directory for an editable ZIP and local proofs')
    parser.add_argument('--layout',help='Key from the creator layout file. Defaults to all layouts')
    parser.add_argument('--episode',type=Path,help='An ordered JSON list of fresh thumbnail concepts')
    parser.add_argument('--fields',type=Path,help='JSON overrides for one layout. Image paths relative to this JSON')
    parser.add_argument('--list',action='store_true',help='Show slot names and default content only')
    parser.add_argument('--zip-only',action='store_true')
    args = parser.parse_args()
    if args.episode and (args.layout or args.fields or args.list):
        parser.error('Use --episode without --layout, --fields or --list')
    if args.fields and (not args.layout or args.list):
        parser.error('--fields requires --layout without --list')
    try:
        render(args)
    except (OSError, ValueError, KeyError, TypeError) as err:
        parser.error(str(err))


def render(args):
    brand = Brand(args.brand)
    root = args.brand.parent / 'thumbnail-templates'
    catalog = root / 'layouts.json'
    try:
        layouts = json.loads(catalog.read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise ValueError(f'Thumbnail sets require a creator-provided layout file at {catalog}. '
                         'Use thumbnail.py for an individual local proof.') from None
    if not isinstance(layouts, dict) or not layouts or any(
            not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', key) for key in layouts):
        raise ValueError('Invalid layout names')
    if args.layout is not None:
        if args.layout not in layouts:
            raise ValueError('Choose from ' + ', '.join(layouts))
        layouts = {args.layout: layouts[args.layout]}
    if args.list:
        for name,layout in layouts.items():
            print(name, {n['slot']:n.get('text',n.get('file')) for n in layout['layers'] if 'slot' in n})
        return
    if args.episode:
        concepts = json.loads(args.episode.read_text(encoding='utf-8'))
        if not isinstance(concepts, list) or not concepts:
            raise ValueError('Expected an ordered list of concepts')
    else:
        keys = list(layouts)
        if args.layout is None:
            # One set is one Canva design. Preview layouts that share the first canvas.
            keys = [key for key in keys if canvas(layouts[key]) == canvas(layouts[keys[0]])]
            for key in layouts.keys() - set(keys):
                print(f'Skipped {key}: another canvas. Render it with --layout {key}', file=sys.stderr)
        concepts = [{'layout':key} for key in keys]
        if args.fields:
            concepts[0]['fields'] = json.loads(args.fields.read_text(encoding='utf-8'))
    source = args.episode or args.fields
    assets, sections, previews, size = {}, [], {}, None
    for number, concept in enumerate(concepts, 1):
        if not isinstance(concept, dict):
            raise ValueError(f'Expected an object for page {number}')
        key = concept.get('layout')
        if key not in layouts:
            raise ValueError('Choose from ' + ', '.join(layouts))
        layout = layouts[key].copy()
        if args.episode:
            layout['title'] = concept.get('title')
            if 'bg' in concept:
                layout['bg'] = concept['bg']
            if 'layers' in concept:
                layout['layers'] = concept['layers']
            if 'canvas' in concept:
                layout['canvas'] = concept['canvas']
            key = f'{number:02d}-{key}'
        validate(layout, brand)
        if sections and canvas(layout) != size:
            raise ValueError('Keep every page of one episode spec on the same canvas. Put Short pages in their own spec')
        size = canvas(layout)
        fields = concept.get('fields', {})
        if not isinstance(fields,dict) or not all(isinstance(s,str) for s in fields.values()):
            raise ValueError('Fields must be an object with string values')
        if source:
            slots = [n['slot'] for n in layout['layers'] if 'slot' in n]
            if not slots or len(slots) != len(set(slots)) or fields.keys() != set(slots):
                raise ValueError(f"Specify exactly these slots: {slots}")
            for n in layout['layers']:
                if 'file' in n:
                    fields[n['slot']] = str(source.parent / fields[n['slot']])
        section, proof = page(layout,root,brand,fields,assets)
        sections.append(section)
        previews[key] = proof
    args.out.mkdir(parents=True,exist_ok=False)
    with zipfile.ZipFile(args.out/'canva.zip','x',zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('index.html','<!doctype html><html><head><meta charset="utf-8"></head>'
                         '<body style="margin:0">'+''.join(sections)+'</body></html>')
        for name,data in assets.items():
            archive.writestr(name,data)
    if not args.zip_only:
        with TemporaryDirectory() as tmp:
            for key, proof in previews.items():
                target = Path(tmp)/'proof.png'
                subprocess.run(['rsvg-convert','-o',target],input=proof.encode(),env=brand.env,check=True)
                subprocess.run(['magick',target,'-quality','94',args.out/(key+'.jpg')],check=True)
    print(args.out/'canva.zip')


if __name__ == '__main__':
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8')
    main()
