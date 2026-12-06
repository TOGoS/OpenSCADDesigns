// MinCup0.1
// 
// A very minimal TOGridPile cup.
// Actually less than that because it can only do 'block' segmentation.
// But walls an floor are guaranteed thin.

block_size = "5atom 4atom 1atom";
wall_actual_thickness = "1u";
lip_enabled = true;

$tgx11_offset = -0.1;
$fn = 12;

/* [Debugging] */

corner_cutout_enabled = false;

module __mincup0__end_params() { }

use <../lib/TOGMod1.scad>
use <../lib/TOGMod1Constructors.scad>
use <../lib/TOGUnits1.scad>
use <../lib/TOGStringLib1.scad>
use <../lib/TOGPath1.scad>
use <../lib/TOGPolyhedronLib1.scad>

block_size_strs = togstr1_tokenize(block_size, " ");
block_size_cas = togunits1_vec_to_cas(block_size_strs);
block_size_mm = togunits1_decode_vec(block_size_cas, unit="mm");
wall_actual_thickness_mm = togunits1_to_mm(wall_actual_thickness);

u = togunits1_to_mm("u");
footbev = 0.4;

togmod1_domodule(
	let( main = tphl1_make_polyhedron_from_layer_function(
		let( o1 = $tgx11_offset )
		let( oh = o1*(sqrt(2)-1) )
		let( z1 = block_size_mm[2] )
		let( wt = wall_actual_thickness_mm )
		let( wh = wt*(sqrt(2)-1) )
		let( slz1 = z1 - 1*u - o1 )
		let( slz0 = slz1 - abs((-wt+o1) - (-3*u-o1)) )
		[
			// Up the outside
			[    0        - o1, 0  - 1*u     - footbev + o1],
			[footbev      - oh, 0  - 1*u               + o1],
			[    1*u      - oh, 0  - 1*u               + o1],
			[    2*u      - oh, 0                      + o1],
			// Lip
			each lip_enabled ? [
				[     z1 + 1*u - o1, 0                     + o1],
				[     z1 + 1*u - o1, 0 - 1*u               - o1],
				[     z1       - o1, 0 - 1*u               - o1],
				[     z1       - o1, 0 - 3*u               - o1],
				[     slz1         , 0 - 3*u               - o1],
				[     slz0         , 0       - wt          + o1],
			] : [
				[     z1      - o1, 0                      + o1],
				[     z1       - o1, 0       - wt          + o1],
			],
			// Back down the inside
			[    2*u + wh  - oh, 0       - wt          + o1],
			[    1*u + wh  - oh, 0 - 1*u - wt          + o1],
			[    0   + wt  - o1, 0 - 2*u - wh          + o1],
		],
		function(zo) togpath1_rath_to_polypoints(
			togpath1_make_rectangle_rath([block_size_mm[0], block_size_mm[1]], corner_ops=[["bevel", max(3.165, -zo[1]*0.5+1)], ["round", max(1, -zo[1]*0.5+0.5)], ["offset", zo[1]]])
		),
		layer_points_transform = "key0-to-z"
	))
	["difference",
		main,
	   if( corner_cutout_enabled ) ["translate", [block_size_mm[0]/2, block_size_mm[1]/2, block_size_mm[2]/2], togmod1_make_cuboid([block_size_mm[0], block_size_mm[1], block_size_mm[2]*2])]
	]
);
