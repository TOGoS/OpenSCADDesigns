// P2658[.1]Like

block_width   = "1chunk";
block_depth   = "1chunk";
block_height  = "1chunk";
bottom_segmentation = "chunk";
octhole_width = "1+3/8inch";
sqahole_width = "1+1/4inch";
lip_height = "1.6mm";;

chunk_center_hole_style = "none";

magnet_hole_diameter = "6.2mm";
// e.g. "2.4mm" if you want magnet holes
magnet_hole_depth    = "0mm";

$tgx11_offset = -0.15;
$fn = 24;

module __p2658like__enc_params() { }

use <../lib/TGx11.1Lib.scad>
use <../lib/TOGHoleLib2.scad>
use <../lib/TOGMod1.scad>
use <../lib/TOGMod1Constructors.scad>
use <../lib/TOGUnits1.scad>

$togridlib3_unit_table = tgx11_get_default_unit_table();

block_size_strs   = [block_width, block_depth, block_height];
block_size_ca     = togunits1_vec_to_cas(block_size_strs);
block_size_mm     = togunits1_vec_to_mms(block_size_ca);
block_size_chunks = togunits1_decode_vec(block_size_ca, unit="chunk");
lip_height_mm     = togunits1_to_mm(lip_height);
octhole_width_mm  = togunits1_to_mm(octhole_width);
sqahole_width_mm  = togunits1_to_mm(sqahole_width);
chunk_mm          = togunits1_to_mm("1chunk");
u_mm              = togunits1_to_mm("1u");

magnet_hole_diameter_mm = togunits1_decode(magnet_hole_diameter);
magnet_hole_depth_mm    = togunits1_decode(magnet_hole_depth);

block_zrange = [-$tgx11_offset, block_size_mm[2]+$tgx11_offset];
outer_zrange = [-$tgx11_offset-1, block_size_mm[2]+max(lip_height_mm,$tgx11_offset)+1];

atom_bottom_subtractions = [
	if( magnet_hole_depth_mm > 0 && magnet_hole_diameter_mm > 0 ) togmod1_linear_extrude_z([-1,magnet_hole_depth_mm], togmod1_make_circle(d=magnet_hole_diameter_mm)),
];

function square_dims(x) = [x,x];

use <../lib/TOGridLib3.scad>

togmod1_domodule(
	let( floor_z = 6.35 )
	let( w=octhole_width_mm+$tgx11_offset*2 )
	let( chunk_cavity =
		let( cavity_hull = tgx11_mid( [[1,"chunk"],[1,"chunk"]], outer_zrange, $tgx11_offset = -u_mm-$tgx11_offset ) )
		["intersection",
			cavity_hull,
			["union",
				togmod1_linear_extrude_z([block_zrange[1], outer_zrange[1]+2], togmod1_make_rect([chunk_mm*2, chunk_mm*2])),
				togmod1_linear_extrude_z([        floor_z, outer_zrange[1]+1], ["union",
					["intersection",
						["rotate", [0,0,45], togmod1_make_rect(        square_dims(octhole_width_mm-$tgx11_offset*2))],
						if( octhole_width_mm < togunits1_to_mm("1+3/8inch") )
						["rotate", [0,0, 0], togmod1_make_rect(        square_dims(octhole_width_mm-$tgx11_offset*2))],
					],
					["rotate", [0,0, 0], togmod1_make_beveled_rect(square_dims(sqahole_width_mm-$tgx11_offset*2),
						bev=togunits1_to_mm("tgp-standard-bevel")+$tgx11_offset*0.8)],
				]),
				["translate", [0,0,floor_z], tog_holelib2_hole(chunk_center_hole_style, depth=floor_z+1, inset=0.1)],
			]
		]
	)
	["difference",
		tgx11_block(
			block_size_ca,
			bottom_segmentation = bottom_segmentation,
			bottom_shape = "footed",
			bottom_foot_bevel = 0.4,
			bottom_v6hc_style = "none",
			atom_bottom_subtractions = atom_bottom_subtractions,
			top_segmentation = lip_height_mm >= 0 ? "solid-lip" : "chunk",
			mid_segmentation = lip_height_mm >= 0 ? "block" : "chunk",
			top_v6hc_style = "none",
			lip_height = lip_height_mm
		),
		
		for( ym=[-block_size_chunks[1]/2+0.5 : 1 : block_size_chunks[1]/2-0.5] )
		for( xm=[-block_size_chunks[0]/2+0.5 : 1 : block_size_chunks[0]/2-0.5] )
		["translate", [xm*chunk_mm, ym*chunk_mm], chunk_cavity],
	]
);
