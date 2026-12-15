"""Synthetic samples for the formats three.js imports directly (OBJ+MTL+TGA, STL, DAE+PNG, FBX ASCII).
Run: python -P tests/make_generic_samples.py  -> tests/samples_generic/"""
import os
from PIL import Image

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'samples_generic')
os.makedirs(OUT, exist_ok=True)

def tex(name):
    im = Image.new('RGB', (16, 16))
    for y in range(16):
        for x in range(16):
            im.putpixel((x, y), (200, 60, 40) if (x // 4 + y // 4) % 2 else (230, 230, 230))
    im.save(os.path.join(OUT, name))

V = [(-1, -0.5, -2), (1, -0.5, -2), (1, 0.5, -2), (-1, 0.5, -2), (-1, -0.5, 2), (1, -0.5, 2), (1, 0.5, 2), (-1, 0.5, 2)]
QUADS = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (2, 3, 7, 6), (1, 2, 6, 5), (0, 4, 7, 3)]
UV = [(0, 0), (1, 0), (1, 1), (0, 1)]
TRIS = [t for q in QUADS for t in ((q[0], q[1], q[2]), (q[0], q[2], q[3]))]

# OBJ + MTL + TGA
tex('box_obj.tga')
with open(os.path.join(OUT, 'box.mtl'), 'w') as f:
    f.write('newmtl hull\nKd 1 1 1\nmap_Kd box_obj.tga\n')
with open(os.path.join(OUT, 'box.obj'), 'w') as f:
    f.write('mtllib box.mtl\no Hull\n')
    for v in V: f.write('v %g %g %g\n' % v)
    for u in UV: f.write('vt %g %g\n' % u)
    f.write('usemtl hull\n')
    for q in QUADS: f.write('f ' + ' '.join('%d/%d' % (q[i] + 1, i + 1) for i in range(4)) + '\n')

# STL (ascii)
with open(os.path.join(OUT, 'box.stl'), 'w') as f:
    f.write('solid box\n')
    for t in TRIS:
        f.write(' facet normal 0 0 0\n  outer loop\n' + ''.join('   vertex %g %g %g\n' % V[i] for i in t) + '  endloop\n endfacet\n')
    f.write('endsolid box\n')

# COLLADA + PNG
tex('box_dae.png')
pos = ' '.join('%g %g %g' % v for v in V)
uvs = ' '.join('%g %g' % u for u in UV)
p = ' '.join('%d %d' % (q[i], i) for q in QUADS for i in range(4))
dae = f'''<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><up_axis>Y_UP</up_axis></asset>
<library_images><image id="img"><init_from>box_dae.png</init_from></image></library_images>
<library_effects><effect id="fx"><profile_COMMON>
<newparam sid="surf"><surface type="2D"><init_from>img</init_from></surface></newparam>
<newparam sid="samp"><sampler2D><source>surf</source></sampler2D></newparam>
<technique sid="t"><lambert><diffuse><texture texture="samp" texcoord="UV"/></diffuse></lambert></technique>
</profile_COMMON></effect></library_effects>
<library_materials><material id="mat"><instance_effect url="#fx"/></material></library_materials>
<library_geometries><geometry id="g"><mesh>
<source id="pos"><float_array id="pa" count="24">{pos}</float_array><technique_common><accessor source="#pa" count="8" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
<source id="uv"><float_array id="ua" count="8">{uvs}</float_array><technique_common><accessor source="#ua" count="4" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common></source>
<vertices id="v"><input semantic="POSITION" source="#pos"/></vertices>
<polylist material="m" count="6"><input semantic="VERTEX" source="#v" offset="0"/><input semantic="TEXCOORD" source="#uv" offset="1" set="0"/>
<vcount>4 4 4 4 4 4</vcount><p>{p}</p></polylist>
</mesh></geometry></library_geometries>
<library_visual_scenes><visual_scene id="s"><node id="Hull" name="Hull"><instance_geometry url="#g"><bind_material><technique_common><instance_material symbol="m" target="#mat"><bind_vertex_input semantic="UV" input_semantic="TEXCOORD" input_set="0"/></instance_material></technique_common></bind_material></instance_geometry></node></visual_scene></library_visual_scenes>
<scene><instance_visual_scene url="#s"/></scene>
</COLLADA>'''
open(os.path.join(OUT, 'box.dae'), 'w').write(dae)

# FBX 7.4 ASCII
tex('box_fbx.png')
verts = ','.join('%g,%g,%g' % v for v in V)
pvi = ','.join(','.join(str(q[i]) if i < 3 else str(-q[i] - 1) for i in range(4)) for q in QUADS)
uvl = ','.join('%g,%g' % u for u in UV)
uvi = ','.join('0,1,2,3' for _ in QUADS)
fbx = f'''; FBX 7.4.0 project file
FBXHeaderExtension:  {{
	FBXHeaderVersion: 1003
	FBXVersion: 7400
}}
GlobalSettings:  {{
	Version: 1000
	Properties70:  {{
		P: "UpAxis", "int", "Integer", "",1
		P: "UpAxisSign", "int", "Integer", "",1
		P: "FrontAxis", "int", "Integer", "",2
		P: "FrontAxisSign", "int", "Integer", "",1
		P: "CoordAxis", "int", "Integer", "",0
		P: "CoordAxisSign", "int", "Integer", "",1
		P: "UnitScaleFactor", "double", "Number", "",1
	}}
}}
Objects:  {{
	Geometry: 100, "Geometry::box", "Mesh" {{
		Vertices: *{len(V) * 3} {{
			a: {verts}
		}}
		PolygonVertexIndex: *{len(QUADS) * 4} {{
			a: {pvi}
		}}
		LayerElementUV: 0 {{
			Version: 101
			Name: "UVMap"
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "IndexToDirect"
			UV: *8 {{
				a: {uvl}
			}}
			UVIndex: *{len(QUADS) * 4} {{
				a: {uvi}
			}}
		}}
		LayerElementMaterial: 0 {{
			Version: 101
			MappingInformationType: "AllSame"
			ReferenceInformationType: "IndexToDirect"
			Materials: *1 {{
				a: 0
			}}
		}}
		Layer: 0 {{
			Version: 100
			LayerElement:  {{
				Type: "LayerElementUV"
				TypedIndex: 0
			}}
		}}
	}}
	Model: 200, "Model::Hull", "Mesh" {{
		Version: 232
	}}
	Material: 300, "Material::hull", "" {{
		Version: 102
		ShadingModel: "phong"
		Properties70:  {{
			P: "DiffuseColor", "Color", "", "A",1,1,1
		}}
	}}
	Texture: 400, "Texture::hull", "" {{
		Type: "TextureVideoClip"
		FileName: "box_fbx.png"
		RelativeFilename: "box_fbx.png"
	}}
	Video: 500, "Video::hull", "Clip" {{
		Type: "Clip"
		FileName: "box_fbx.png"
		RelativeFilename: "box_fbx.png"
	}}
}}
Connections:  {{
	C: "OO",200,0
	C: "OO",100,200
	C: "OO",300,200
	C: "OP",400,300, "DiffuseColor"
	C: "OO",500,400
}}
'''
open(os.path.join(OUT, 'box.fbx'), 'w').write(fbx)
print('wrote', sorted(os.listdir(OUT)))
