// E3PoopCatcher0.2
// 
// Idea: 3" x 4.5" TOGridPile-compatible container that's
// designed to fit other TOGridPile things inside.
// Slots in the bottom for bolts, like those of 2020GFTGPCup[.scad]
// (p1327, p1328, p1332, p1462).
// 
// v0.2:
// - Options to allow this design to also generate a spacer
// - `lip_height`, `bottom_style` options
// - Separate bottom/mid shapes from top subtraction
// - Wait, tgx11_block can already do all this lol; why'd I duplicate the logic?
//   Maybe in case of bottom/top shapes that aren't TGx11-based.

width  = "2chunk";
depth  = "3chunk";
height = "3/4inch";
// Nominal wall thickness, before $tgx11_offset is applied
wall_thickness = "1/4inch";
// Nominal floor thickness, before $tgx11_offset is applied
floor_thickness = "1/4inch";
slot_length = "3/8inch";
bottom_style = "tgx11-m-chatom"; // ["flat", "tgx11-m-chatom"]
top_style    = "tgx11-f-block"; // ["flat", "tgx11-f-block", "tgx11-f-chunk"]
bottom_membrane_thickness = "0.2mm";
lip_height = "1.5mm";

$fn = 48;
$tgx11_offset = -0.15;

module __e3poopcatcher0__end_params() { }

use <../lib/TOGHoleLib2.scad>
use <../lib/TOGMod1.scad>
use <../lib/TOGMod1Constructors.scad>
use <../lib/TGx11.1Lib.scad>
use <../lib/TOGUnits1.scad>
use <../lib/TOGPolyhedronLib1.scad>

$togridlib3_unit_table = tgx11_get_default_unit_table();
$togunits1_default_unit = "mm";

atom_mm            = togunits1_to_mm("atom");
chunk_mm           = togunits1_to_mm("chunk");
halfchunk_mm       = togunits1_to_mm("1/2chunk");
width_ca           = togunits1_to_ca(width);
depth_ca           = togunits1_to_ca(depth);
height_ca          = togunits1_to_ca(height);
width_halfchunks   = togunits1_decode(width, unit="1/2chunk");
depth_atoms        = togunits1_decode(depth, unit="atom");
width_mm           = togunits1_to_mm(width);
depth_mm           = togunits1_to_mm(depth);
height_mm          = togunits1_to_mm(height);
wall_thickness_mm  = togunits1_to_mm(wall_thickness);
floor_thickness_mm = togunits1_to_mm(floor_thickness);
slot_length_mm     = togunits1_to_mm(slot_length);
bottom_membrane_thickness_mm = togunits1_to_mm(bottom_membrane_thickness);
lip_height_mm      = togunits1_to_mm(lip_height);

hole_bottom_z = bottom_membrane_thickness_mm <= 0 ? -1 : bottom_membrane_thickness_mm - $tgx11_offset;
hole_top_z = floor_thickness_mm+$tgx11_offset;

togmod1_domodule(
	let( slot = ["render", tog_holelib2_slot("THL-1023", [hole_bottom_z, hole_top_z, floor_thickness_mm+2], [[-slot_length_mm/2,0],[slot_length_mm/2,0]])] )
	let( slot_positions = [
		for( xm=[-width_halfchunks/2+0.5 : 1 : width_halfchunks/2-0.5] )
		for( ym=[-depth_atoms/2+0.5 : 1 : depth_atoms/2-0.5] )
		[xm*halfchunk_mm, ym*atom_mm]
	])
	let( actual_height_mm = height_mm + lip_height_mm )
	// Copied straight from tgx11_block; maybe this should become tgx11_block_xy_intersector or something:
	let( the_mid = tphl1_extrude_polypoints([0, actual_height_mm],
		tgx11_chunk_xs_points(
			size = [width_mm, depth_mm],
			offset = $tgx11_offset
		)
	))
	let( the_bottom = 
		bottom_style == "flat" ? togmod1_linear_extrude_z([0, actual_height_mm], togmod1_make_rect([width_mm + 19, depth_mm+19])) :
		bottom_style == "tgx11-m-chatom" ? tgx11_block_bottom(
			[width_ca, depth_ca, [actual_height_mm + 19, "mm"]],
		   segmentation = "chatom",
			foot_bevel = 0.4
		) :
		assert(false, str("Unrecognized bottom_style: '", bottom_style, "'"))
	)
	let( the_top_subtraction = ["translate", [0,0,height_mm], tgx11_block_bottom(
		[width_ca, depth_ca, [height_mm + 22, "mm"]],
		segmentation =
			top_style == "flat" ? "none" :
			top_style == "tgx11-f-chunk" ? "chunk" :
			top_style == "tgx11-f-block" ? "block" :
			assert(false, str("Unrecognized top_style: '", top_style, "'")),
		v6hc_style = "none",
		$tgx11_gender = "f",
		$tgx11_offset = -$tgx11_offset
	)])
	let( the_hull = ["difference",
		["intersection", the_bottom, the_mid],
		the_top_subtraction,
	])
	["difference",
		the_hull,
		
		// Cavity
		let( cz0 = floor_thickness_mm + $tgx11_offset )
		togmod1_linear_extrude_z([cz0, max(cz0, actual_height_mm)+1],
			togmod1_make_rounded_rect([
				width_mm - (wall_thickness_mm+$tgx11_offset)*2,
				depth_mm - (wall_thickness_mm+$tgx11_offset)*2
			], r=max(0.4, 1.5 + $tgx11_offset))
		),
		
		// Bolt slots
		for( pos = slot_positions )
		["translate", pos, slot],
	]
);
