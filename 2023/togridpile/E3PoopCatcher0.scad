// E3PoopCatcher0.1
// 
// Idea: 3" x 4.5" TOGridPile-compatible container that's
// designed to fit other TOGridPile things inside.
// Slots in the bottom for bolts, like those of 2020GFTGPCup[.scad]
// (p1327, p1328, p1332, p1462).

width  = "2chunk";
depth  = "3chunk";
height = "3/4inch";
// Nominal wall thickness, before $tgx11_offset is applied
wall_thickness = "1/4inch";
// Nominal floor thickness, before $tgx11_offset is applied
floor_thickness = "1/4inch";
slot_length = "3/8inch";
bottom_membrane_thickness = "0.2mm";

$fn = 48;
$tgx11_offset = -0.15;
$togunits1_default_unit = "mm";

module __e3poopcatcher0__end_params() { }

use <../lib/TOGHoleLib2.scad>
use <../lib/TOGMod1.scad>
use <../lib/TOGMod1Constructors.scad>
use <../lib/TGx11.1Lib.scad>
use <../lib/TOGUnits1.scad>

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

$togridlib3_unit_table = tgx11_get_default_unit_table();

hole_bottom_z = bottom_membrane_thickness_mm <= 0 ? -1 : bottom_membrane_thickness_mm - $tgx11_offset;
hole_top_z = floor_thickness_mm+$tgx11_offset;

togmod1_domodule(
	let( slot = ["render", tog_holelib2_slot("THL-1023", [hole_bottom_z, hole_top_z, floor_thickness_mm+2], [[-slot_length_mm/2,0],[slot_length_mm/2,0]])] )
	let( slot_positions = [
		for( xm=[-width_halfchunks/2+0.5 : 1 : width_halfchunks/2-0.5] )
		for( ym=[-depth_atoms/2+0.5 : 1 : depth_atoms/2-0.5] )
		[xm*halfchunk_mm, ym*atom_mm]
	])
	["difference",
		tgx11_block(
			[width_ca, depth_ca, height_ca],
			bottom_segmentation = "chatom",
			bottom_foot_bevel = 0.4,
			top_segmentation = "block",
			lip_height = 1.5
		),
		
		// Cavity
		togmod1_linear_extrude_z([floor_thickness_mm + $tgx11_offset, height_mm+20],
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
