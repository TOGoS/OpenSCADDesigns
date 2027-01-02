// RopeyHook0.1

$fn = 24;
$tgx11_offset = -0.1;

module __ropeyhook0__end_params() { }

use <../lib/TOGMod1.scad>
use <../lib/TOGMod1Constructors.scad>
use <../lib/TOGPath1.scad>
use <../lib/TOGPolyhedronLib1.scad>
use <../lib/Flangify0.scad>

w = 25.4;
h = 25.4;
l = 76.2;
ht = h/3;

togmod1_domodule(
	["difference",
		tphl1_make_polyhedron_from_layer_function(
			let( b=1 )
			[
				[-h/2  -$tgx11_offset, -b],
				[-h/2+b-$tgx11_offset,  0],
				[ h/2-b-$tgx11_offset,  0],
				[ h/2  -$tgx11_offset, -b],
			],
			function(zo) 
				let( icops = [["round", ht*($fn/2-1)/$fn]] )
				let( mcops = [["round", ht*2/3]] )
				let( ocops = [["round", ht*4/3]] )
				let( rn = [
					["togpath1-rathnode", [ l/2     , -h/2   ], each ocops],
					["togpath1-rathnode", [ l/2     ,  h/2-ht], each icops],
					["togpath1-rathnode", [ l/2-ht  ,  h/2-ht], each icops],
					["togpath1-rathnode", [ l/2-ht  , -h/2+ht], each icops],
					["togpath1-rathnode", [ l/2-ht*2, -h/2+ht], each icops],
					["togpath1-rathnode", [ l/2-ht*2,  h/2   ], each mcops],
				] )
				togpath1_rath_to_polypoints(togpath1_offset_rath(["togpath1-rath",
					each rn,
					for(n=rn) [n[0], n[1]*-1, for(i=[2:1:len(n)-1]) n[i]],
				], zo[1]+$tgx11_offset)),
			layer_points_transform = "key0-to-z"
		),
		
		let( holez1=h/2+$tgx11_offset+1/128 )
		["rotate", [90,0,0], flangify0_extrude_z(flangify0_spec_to_zrs(flangify0_extend(10, 10, ["zdopses",
			["zdops", [-holez1   , 20]],
			["zdops", [-holez1   ,  8], ["round", 3]],
			["zdops", [ holez1   ,  8], ["round", 3]],
			["zdops", [ holez1   , 20]],
		])))],
	]
);
