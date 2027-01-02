#!/usr/bin/env deno -A

import Builder, { BuildContext, BuildRule } from 'https://deno.land/x/tdbuilder@0.5.19/Builder.ts';
import { HashAlgorithm, BITPRINT_ALGORITHM } from './src/lib/ts/_util/hash.ts';
import { toUint8Array } from './src/lib/ts/_util/bufutil.ts';
import { type FilePath, basename, relativePath } from './src/lib/ts/_util/pathutil.ts';
import { parseScadDirectives, type ScadDirectives } from './src/lib/ts/_util/scaddirectives.ts';

//// Utility functions

type RerunMode = "skip"|"error"|"overwrite";

let scadRerunMode : RerunMode = "error";

function* map<T,U>(input:Iterable<T>, fn:(x:T) => U) : Iterable<U> {
	for( const x of input ) yield fn(x);
}
function* flatMap<T,U>(input:Iterable<T>, fn:(x:T) => Iterable<U>) : Iterable<U> {
	for( const x of input ) for( const y of fn(x) ) yield y;
}

function flattenObj<T>(input:Iterable<{[k:string]: T}>) : {[k:string]: T} {
	const res : {[k:string]: T} = {};
	for( const obj of input ) {
		for( const k in obj ) {
			res[k] = obj[k];
		}
	}
	return res;
}

const OPENSCAD202101_CMD = "x:OpenSCAD202101Com" as const;
const OPENSCAD20240727_CMD = "x:OpenSCAD20240727Com" as const;
const OPENSCAD20261031_CMD = "x:OpenSCAD20261031Com" as const;
const OPENSCAD2024_MANIFOLD_CMD = "x:OpenSCAD20240727Com+Manifold" as const;
// 2026 gets both backend variants (the pinning 2024 only half-had):
const OPENSCAD2026_MANIFOLD_CMD = "x:OpenSCAD20261031Com+Manifold" as const;
const OPENSCAD2026_CGAL_CMD = "x:OpenSCAD20261031Com+CGAL" as const;
const DEFAULT_OPENSCAD_CMD = OPENSCAD202101_CMD;

type BaseOpenSCADCmd =
	typeof OPENSCAD202101_CMD |
	typeof OPENSCAD20240727_CMD |
	typeof OPENSCAD20261031_CMD;

type OpenSCADCmd =
	BaseOpenSCADCmd |
	typeof OPENSCAD2024_MANIFOLD_CMD |
	typeof OPENSCAD2026_MANIFOLD_CMD |
	typeof OPENSCAD2026_CGAL_CMD;

type OpenSCADFeatureName = "manifold"|"cgal";

/**
 * What each command actually provides, by *default behavior* (not
 * what its binary could be argued into): the vocabulary directives
 * are checked against, plus advisory speed ranks for 'prefers=speed:fast'.
 * Key facts: only 2021.01 honors complex-list customizer values (2024+
 * silently drops them); 2026's default engine is Manifold, but an
 * unpinned 2026 command claims no engine at all -- prefer the explicit
 * +Manifold/+CGAL variants.  Probe narratives: AGENT-DEVLOG.md,
 * 2026-11-26/27.
 */
type CommandProfile = { features: string[], speedRank: number };
const OPENSCAD_COMMAND_PROFILES : Readonly<{[cmd:string]: CommandProfile}> = {
	[OPENSCAD202101_CMD]:     { features: ["csg-engine:cgal", "complex-list-parameters"], speedRank: 1 },
	[OPENSCAD20240727_CMD]:   { features: ["csg-engine:cgal"], speedRank: 1 },
	[OPENSCAD2024_MANIFOLD_CMD]: { features: ["csg-engine:cgal", "csg-engine:manifold"], speedRank: 2 },
	[OPENSCAD2026_MANIFOLD_CMD]: { features: ["csg-engine:manifold"], speedRank: 3 }, // probe: 0.06s vs CGAL's 2.2s on OvalNut0
	[OPENSCAD2026_CGAL_CMD]:  { features: ["csg-engine:cgal"], speedRank: 1 },
	[OPENSCAD20261031_CMD]:   { features: [], speedRank: 3 }, // *probably* Manifold, but not asserted -- use the explicit +Manifold variant
};

/**
 * Pick a command satisfying the directives: the pin if declared (must
 * satisfy requires), else the default if it qualifies, else the
 * alphabetically-first qualifier (fastest with 'prefers=speed:fast');
 * sorted, so table order never affects picks.  requires = contracts
 * (throw); prefers = wishes (warn/ignore).
 */
const missingFeatures = (profile:CommandProfile|undefined, requires:string[]) : string[] =>
	requires.filter(f => !(profile?.features ?? []).includes(f));

function selectOpenscadCommand(d : ScadDirectives|null, warn:(msg:string)=>void,
	profiles:Readonly<{[cmd:string]:CommandProfile}> = OPENSCAD_COMMAND_PROFILES,
) : OpenSCADCmd {
	if( d == null ) return DEFAULT_OPENSCAD_CMD;
	const allFeatures = new Set(Object.values(profiles).flatMap(p => p.features));
	for( const tok of d.requires ) {
		if( !allFeatures.has(tok) ) throw new Error(`Unknown required feature '${tok}' (known: ${[...allFeatures].join(', ')})`);
	}
	for( const tok of d.prefers ) {
		if( tok != "speed:fast" ) warn(`Ignoring unknown preference '${tok}'`);
	}
	const qualifying = (cmd:OpenSCADCmd) => missingFeatures(profiles[cmd], d.requires).length == 0;
	if( d.pin != undefined ) {
		const cmd = d.pin as OpenSCADCmd;
		if( profiles[cmd] == undefined ) throw new Error(`Pinned command '${d.pin}' is not a known x: pseudo-command`);
		const missing = missingFeatures(profiles[cmd], d.requires);
		if( missing.length > 0 ) throw new Error(`Pinned command '${d.pin}' lacks required features: ${missing.join(', ')}`);
		return cmd;
	}
	// default wins while it qualifies; preferences pick among the rest
	if( qualifying(DEFAULT_OPENSCAD_CMD) ) return DEFAULT_OPENSCAD_CMD;
	const qualified = Object.keys(profiles)
		.filter(cmd => missingFeatures(profiles[cmd], d.requires).length == 0)
		.sort();
	if( qualified.length == 0 ) {
		// each known, none jointly satisfiable; any pick would silently
		// render defaults:
		throw new Error(`No command satisfies requires: ${d.requires.join(', ')}`);
	}
	if( !d.prefers.includes("speed:fast") ) return qualified[0] as OpenSCADCmd;
	const rankOf = (cmd:string) => profiles[cmd as OpenSCADCmd].speedRank;
	return qualified.reduce((a,b) => rankOf(b) > rankOf(a) ? b : a) as OpenSCADCmd;
}

// See also: `SynthGen2100/P0019/packages/sgutils@0.1/tdarx/openscad.ts`
// which is where this naming convention (minus the version) is copied from.
const OPENSCAD202101_COM   = Deno.env.get("OPENSCAD_202101_CLI_EXE"  ) ?? "x:UnconfiguredCommand:OPENSCAD_202101_CLI_EXE"  ;
const OPENSCAD20240727_COM = Deno.env.get("OPENSCAD_20240727_CLI_EXE") ?? "x:UnconfiguredCommand:OPENSCAD_20240727_CLI_EXE";
const OPENSCAD20261031_COM = Deno.env.get("OPENSCAD_20261031_CLI_EXE") ?? "x:UnconfiguredCommand:OPENSCAD_20261031_CLI_EXE";
const MAGICK_EXE = Deno.env.get("MAGICK_EXE") ?? "C:/Program Files/ImageMagick-7.1.0-Q16-HDRI/magick.exe";
const ATTRIB_EXE = "attrib"; // For `chmod -w`ing on Windows, `attrib +r`

// Same resolver that serves the .tef `openscad-rendering-ref` URLs.
const URI_RES_RAW_BASE = "http://picture-files.nuke24.net/uri-res/raw";

const defaultRenderSize = 3072;
// Version numbers to change when I break/fix stuff:
const stlBuilderVersion       = "b1318";
const renderPngBuilderVersion = "b1322";
const crushPngBuilderVersion  = "b1327";
const fromStlBuilderVersion   = "b1328";

type Vec2<T> = [T, T];
type Vec3<T> = [T, T, T];

const defaultCameraPosition : Vec3<number> = [-10, -10, 10];

const RESOLVED_PROMISE = Promise.resolve();

type Commande = {
	argv : string[]
}

function quotedArgv(argv:string[]) : string {
	return argv.map(arg => {
		if( /^[a-zA-Z0-9_\+\-\.]+$/.test(arg) ) {
			return arg;
		} else {
			return `"${
				arg
					.replaceAll('\\', '\\\\')
				   .replaceAll('"', '\\"')
			}"`;
		}
	}).join(' ');
}

class ProcessQueue {
	private queue: (() => void)[] = [];
	private activeCount = 0;
	private readonly maxConcurrency: number;
	
	constructor(maxConcurrency: number = 1) {
		this.maxConcurrency = maxConcurrency;
	}
	
	enqueue<T>(producer: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const execute = async () => {
				this.activeCount++;
				try {
					const result = await producer();
					resolve(result);
				} catch (error) {
					reject(error);
				} finally {
					this.activeCount--;
					this.next();
				}
			};
			
			if (this.activeCount < this.maxConcurrency) {
				execute();
			} else {
				this.queue.push(execute);
			}
		});
	}
	
	private next() {
		if (this.queue.length > 0 && this.activeCount < this.maxConcurrency) {
			const nextTask = this.queue.shift();
			if (nextTask) {
				nextTask();
			}
		}
	}
}

const processQueues = new Map<string, ProcessQueue>();
function getProcessQueue(name:string, maxConcurrency:number) : ProcessQueue {
	let queue = processQueues.get(name);
	if( queue == undefined ) {
		queue = new ProcessQueue(maxConcurrency);
		processQueues.set(name, queue);
	}
	return queue;
}

const dirsMade = new Map<FilePath,Promise<void>>();
function mkdir(dir:FilePath) : Promise<void> {
	let prom = dirsMade.get(dir);
	if( prom == null ) {
		prom = Deno.mkdir(dir, {recursive:true});
		dirsMade.set(dir, prom);
	}
	return prom;
}

async function run(cmd:Commande, opts:{quiet?:boolean}={}) : Promise<void> {
	if( cmd.argv.length == 0 ) {
		throw new Error("Empty command");
	}
	
	if( cmd.argv[0] == "x:MkDirs" ) {
		return Promise.all(cmd.argv.slice(1).map(p => mkdir(p))).then(() => RESOLVED_PROMISE);
	} else if( cmd.argv[0] == "x:Readonlify" ) {
		// Windows version:
		cmd = {
			argv: [ATTRIB_EXE, "+r", ...cmd.argv.slice(1)]
		};
	} else if( cmd.argv[0] == "x:Hardlink" ) {
		const src = cmd.argv[1];
		const dst = cmd.argv[2];
		try {
			await Deno.remove(dst);
		} catch( _e ) {
			// Ignore; maybe it just didn't exist.
		}
		console.log(`Hardlinking: ${dst} = ${src}`);
		await Deno.link(src, dst);
		// Hardlinks are a case where the timestamp on the result doesn't
		// reflect the time it was put there, so write a 'built marker':
		await writeBuiltMarker(dst);
		return;
	}
	
	let m : RegExpMatchArray | null;
	if( (m = /^x:MaxConcurrency:([^:]+):(\d+)/.exec(cmd.argv[0])) != null ) {
		const queueName = m[1];
		const maxConcurrency = +m[2];
		const queue = getProcessQueue(queueName, maxConcurrency);
		return queue.enqueue(() => run({argv: cmd.argv.slice(1)}));
	}
	
	const realExe =
		cmd.argv[0] == OPENSCAD202101_CMD ? OPENSCAD202101_COM :
		cmd.argv[0] == OPENSCAD20240727_CMD || cmd.argv[0] == OPENSCAD2024_MANIFOLD_CMD ? OPENSCAD20240727_COM :
		cmd.argv[0] == OPENSCAD20261031_CMD || cmd.argv[0] == OPENSCAD2026_MANIFOLD_CMD || cmd.argv[0] == OPENSCAD2026_CGAL_CMD ? OPENSCAD20261031_COM :
		cmd.argv[0] == "x:Magick" ? MAGICK_EXE :
		cmd.argv[0];
		
	if( (m = /^x:UnconfiguredCommand:(.*)$/.exec(realExe)) != null ) {
		const missingEnvVar = m[1];
		throw new Error(`Please set environment variable: ${missingEnvVar}`);
	}
	
	if( !opts.quiet ) console.log(`Spawning: ${quotedArgv([realExe, ...cmd.argv.slice(1)])}`);
	
	const dcmd = new Deno.Command(realExe, { args: cmd.argv.slice(1) });
	const proc = dcmd.spawn();
	const status = await proc.status;
	if (!status.success) {
		throw new Error(`${cmd.argv[0]} failed with code ${status.code}`);
	}
}
		
// How to spell an engine feature for one base build (aliases resolved
// upstream; exhaustive switch forces a decision for new commands).
function featureArgsFor(baseCmd: BaseOpenSCADCmd, f: string) : string[] {
	switch( baseCmd ) {
	case OPENSCAD202101_CMD:
	case OPENSCAD20240727_CMD:
		// '--enable' dialect; cgal is the implicit default:
		return f == "cgal" ? [] : ["--enable", f];
	case OPENSCAD20261031_CMD:
		// engines graduated to '--backend' values ('--enable manifold'
		// warns, which --hardwarnings would fail on):
		if( f == "manifold" ) return ["--backend", "Manifold"];
		if( f == "cgal" ) return ["--backend", "CGAL"];
		return ["--enable", f];
	}
}

function openscadCommand(opts : {
	openScadCmd : BaseOpenSCADCmd,
	inScadPath : FilePath,
	inConfigPath? : FilePath,
	openScadFeaturesEnabled : string[],
	presetName? : string,
	renderSize?: Vec2<number>,
	cameraPosition?: Vec3<number>,
	outStlPath? : FilePath,
	outPngPath? : FilePath,
}) : Commande {
	const outPngArgs = opts.outPngPath ? ["-o", opts.outPngPath] : [];
	const outStlArgs = opts.outStlPath ? [
		"--export-format=binstl", // Otherwise it defaults to ASCIISTL
		"-o", opts.outStlPath
	] : [];
	
	if( opts.presetName != undefined && opts.inConfigPath == undefined ) {
		throw new Error("Preset name provided without config file");
	}
	
	const presetArgs = opts.presetName != undefined && opts.inConfigPath != undefined  ?
		["-p", opts.inConfigPath, "-P", opts.presetName] : [];
	
	const imgSizeArgs = opts.renderSize != undefined ?
		[`--imgsize=${opts.renderSize[0]},${opts.renderSize[1]}`] : [];
	
	const cameraArgs = opts.cameraPosition != undefined ?
		[
			`--camera=${opts.cameraPosition[0]},${opts.cameraPosition[1]},${opts.cameraPosition[2]},0,0,0`,
			'--autocenter',
			'--viewall',
		] : [];
	
	const colorSchemeArgs = opts.outPngPath != undefined ? [
		'--colorscheme=Tomorrow Night',
	] : [];
	
	const featureOpts = opts.openScadFeaturesEnabled.flatMap(f => featureArgsFor(opts.openScadCmd, f));
	
	return {argv: [
		"x:MaxConcurrency:OpenSCAD:2",
		opts.openScadCmd,
		"--hardwarnings",
		...featureOpts,
		...presetArgs,
		// OpenSCAD 2021 seemed to treat the option following '--render'
		// as the input .scad filename.
		// If you try to do that with OpenSCAD 2024.07.27, it prints the usage text and exits,
		// annoyingly not giving specifics about what's wrong with the command.
		// Both versions seem to accept this format, with a useless argument to `--render`,
		// and the input .scad path passed as the last argument.
		"--render=useless-render-argument",
		...outStlArgs,
		...colorSchemeArgs,
		...imgSizeArgs,
		...cameraArgs,
		...outPngArgs,
		opts.inScadPath,
	]};
}

function magickCommand(inFile:FilePath, rotation:number, crushSize:number, outFile:FilePath, opts:{paletteSize?:number}={}) : Commande {
	const subSize = (crushSize * 240/256)|0;
	return {argv: [
		"x:Magick",
		'convert',
		inFile,
		'-trim',
		'+repage',
		// '-filter', 'Lanczos',
		'-background', '#1d1f21',
		'-rotate', `${rotation}`,
		'-resize', `${subSize}x${subSize}`,
		'-gravity', 'center',
		'-extent', `${crushSize}x${crushSize}`,
		'-dither', 'None',
		'-colors', ''+(opts.paletteSize ?? 36),
		outFile,
	]};
}

/** Build rule that is an alias for a set of targets */
function brAlias(targetNames:Iterable<string>|AsyncIterable<string>) : BuildRule {
	return {
		targetType: "phony",
		prereqs: targetNames
	};
}

async function hashFile(filePath:FilePath, algo:HashAlgorithm) : Promise<string> {
	const hasher = algo.createHasher();
	using file = await Deno.open(filePath, { read: true });
	for await( const chunk of file.readable ) {
		hasher.update(toUint8Array(chunk));
	}
	return algo.getUrn(toUint8Array(hasher.digest()));
}

async function unlink(path:FilePath) {
	try {
		await Deno.remove(path);
	} catch( e ) {
		if( (e as Error).name == 'NotFound' ) return;
		throw e;
	}
}

// 'built marker' = mtime-surrogate sidecar file,
// used in cases when the target's modification time is unreliable.

/**
 * Given path to some file, returns path to corresponding modification time surrogate file.
 * "foo/bar/baz.txt" => "foo/bar/.baz.txt.built"
 */
function builtMarkerPath(targetPath:FilePath) : FilePath {
	const lastSlash = targetPath.lastIndexOf('/');
	return lastSlash < 0
		? `.${targetPath}.built`
		: targetPath.substring(0, lastSlash+1) + '.' + targetPath.substring(lastSlash+1) + '.built';
}

async function writeBuiltMarker(targetPath:FilePath) : Promise<void> {
	const marker = builtMarkerPath(targetPath);
	await mkdir(marker.substring(0, marker.lastIndexOf('/')) || '.');
	await Deno.writeTextFile(marker, `Hardlink timestamp for ${targetPath}\n`);
}

/**
 * Builder mtime override: max(file mtime, sidecar mtime).
 * A sidecar can only *raise* confidence -- it never masks what the
 * filesystem already knows (e.g. a hand-edited target whose sidecar
 * was left behind).  A missing target returns undefined so mtimeR's
 * own stat yields 'not found' -- never up-to-date, rebuild or error
 * from there as the graph dictates.
 */
const warnedOrphanMarkers = new Set<FilePath>();
async function mtimeWithBuiltMarkers(path:string) : Promise<number|undefined> {
	let fileMtime : number|undefined = undefined;
	let fileMissing = false;
	try {
		fileMtime = (await Deno.stat(path)).mtime?.getTime();
	} catch( e ) {
		if( (e as Error).name != 'NotFound' ) throw e;
		fileMissing = true;
	}
	let markerMtime : number|undefined = undefined;
	try {
		markerMtime = (await Deno.stat(builtMarkerPath(path))).mtime?.getTime();
	} catch( e ) {
		if( (e as Error).name != 'NotFound' ) throw e;
	}
	if( fileMissing ) {
		if( markerMtime != undefined && !warnedOrphanMarkers.has(path) ) {
			warnedOrphanMarkers.add(path);
			console.warn(`WO: ${path} is missing but its built-marker survives. Where'd the file go?`);
		}
		return undefined; // let mtimeR's own stat produce 'not found'
	}
	if( fileMtime == undefined || markerMtime == undefined ) return fileMtime;
	return Math.max(fileMtime, markerMtime);
}

const readTextFile = Deno.readTextFile;

function fileExists(path:FilePath) : Promise<boolean> {
	return Deno.stat(path).then( _stat => true, (err:Error) => {
		if( err.name == "NotFound" ) {
			return false;
		} else {
			return Promise.reject(err);
		}
	});
}

/**
 * Make sure the parent directory exists
 * and that the named file does *not* already exist.
 */
async function mkRoom(path:FilePath) {
	const lastSlashIndex = path.lastIndexOf('/');
	if( lastSlashIndex > 0 ) {
		await mkdir(path.substring(0,lastSlashIndex));
	}
	await unlink(path);
}

function toBaseScadCmdAndImplicitFeatures(cmd: OpenSCADCmd) : { openScadCmd: BaseOpenSCADCmd, implicitFeatures: OpenSCADFeatureName[] } {
	// "+Manifold"/"+CGAL" aliases = base command + implicit engine
	// feature, spelled per-build by featureArgsFor.
	if( cmd === OPENSCAD2024_MANIFOLD_CMD ) {
		return { openScadCmd: OPENSCAD20240727_CMD, implicitFeatures: ["manifold"] };
	}
	if( cmd === OPENSCAD2026_MANIFOLD_CMD ) {
		return { openScadCmd: OPENSCAD20261031_CMD, implicitFeatures: ["manifold"] };
	}
	if( cmd === OPENSCAD2026_CGAL_CMD ) {
		return { openScadCmd: OPENSCAD20261031_CMD, implicitFeatures: ["cgal"] };
	}
	return { openScadCmd: cmd, implicitFeatures: [] };
}

function normalizeFeatureList(input: Iterable<string>) : string[] {
	// Remove duplicates and sort using default string sort.
	return Array.from(new Set(input)).sort();
}

/**
 * Returns:
 * true  => go ahead and rebuilt it
 * false => skip rebuilding it
 */
function onScadOutputExists(targetName:FilePath) {
	switch( scadRerunMode ) {
	case "skip":
		console.log(`${targetName} already exists; skipping rebuilding it; --allow-scad-reruns to override`);
		return false;
	case "error":
		throw new Error(`${targetName} already exists; delete it or run with --skip-scad-reruns or --allow-scad-reruns`)
	case "overwrite":
		// Fall through and carry on.
		return true;
	default:
		throw new Error(`Undecognized scadRerunMode: '${scadRerunMode}'`);
	}
}

/** Where the 'official' outputs (.stl, .png, .tef) for a part go, per the pNNxx convention */
function outDirForPartId(partId:string) : FilePath {
	const m = /^p(\d\d)(\d\d)(?:[\\.-].*)?$/.exec(partId);
	return m != null ? `print-archive/p${m[1]}xx` : `print-archive/misc`;
}

/**
 * The single metadata reader (cache: mutated by design).  Placement
 * warnings log once at the read; missing files resolve null.
 */
const scadFileDirectivesPromiseCache = new Map<FilePath,Promise<ScadDirectives|null>>();
function fetchScadFileDirectives(scadFile:FilePath) : Promise<ScadDirectives|null> {
	let prom = scadFileDirectivesPromiseCache.get(scadFile);
	if( prom == null ) {
		prom = (async () => {
			let text : string;
			try {
				text = await readTextFile(scadFile);
			} catch( e ) {
				if( (e as Error).name != 'NotFound' ) throw e;
				return null;
			}
			const { directives, warnings } = parseScadDirectives(text);
			for( const w of warnings ) console.warn(`WARN: ${scadFile}: ${w}`);
			return directives;
		})();
		scadFileDirectivesPromiseCache.set(scadFile, prom);
	}
	return prom;
}

/**
 * Verify that `scadFile`'s declared directives are valid for the given profile.
 * Throws if not; `scadFile` is only for the error message.
 */
function verifyScadFileDirectives(scadFile:FilePath, cmd:OpenSCADCmd, profile:CommandProfile|undefined, directives:ScadDirectives|null) : void {
	if( directives == null ) return;
	if( directives.pin != undefined && directives.pin != cmd ) {
		throw new Error(`${scadFile} pins openscad=${directives.pin}, but the recipe selects ${cmd}`);
	}
	const missing = missingFeatures(profile, directives.requires);
	if( missing.length > 0 ) {
		throw new Error(`${scadFile} requires ${missing.join(', ')}, but command ${cmd}'s profile lacks them`);
	}
}

const scadFileDirectivesCheckPromises = new Map<string,Promise<void>>(); // cache: mutated by design
function getScadFileDirectivesChecker(scadFile:FilePath, cmd:OpenSCADCmd) : () => Promise<void> {
	const key = `${scadFile} ${cmd}`;
	return () => {
		let prom = scadFileDirectivesCheckPromises.get(key);
		if( prom == null ) {
			prom = fetchScadFileDirectives(scadFile).then(directives =>
				verifyScadFileDirectives(scadFile, cmd, OPENSCAD_COMMAND_PROFILES[cmd], directives));
			scadFileDirectivesCheckPromises.set(key, prom);
		}
		return prom;
	};
}

function osdBuildRules(partId:string, opts:{
	openScadCmd?: OpenSCADCmd,
	openScadFeaturesEnabled?: OpenSCADFeatureName[],
	inScadFile: FilePath,
	cameraPosition?: Vec3<number>,
	cameraPositions?: {[cameraName:string]: Vec3<number>},
	renderSize?: Vec2<number>,
	imageRotation?: number,
	imageSize?: Vec2<number>,
	presetName?: string,
	paletteSize?: number,
	/** Where intermediate (rendered/crushed) files go; defaults to `${outDir}/.temp` */
	tempDir?: FilePath,
}) : {[targetName:string]: BuildRule} {
	const outDir = outDirForPartId(partId);
	const tempDir = opts.tempDir ?? `${outDir}/.temp`;
	
	const renderSize = opts.renderSize ?? [defaultRenderSize, defaultRenderSize];
	const paletteSize = opts.paletteSize ?? 36;

	const recipeCmd = opts.openScadCmd ?? DEFAULT_OPENSCAD_CMD;
	const { openScadCmd, implicitFeatures } = toBaseScadCmdAndImplicitFeatures(recipeCmd);

	// verify the recipe's command against the file's needs (lazy, invoked below)
	const optionsCheck = getScadFileDirectivesChecker(opts.inScadFile, recipeCmd);
	
	let scadVariantSuffix = "";
	
	switch( openScadCmd ) {
	case OPENSCAD202101_CMD:
		break;
	case OPENSCAD20240727_CMD:
		scadVariantSuffix += "+scad20240727";
		break;
	case OPENSCAD20261031_CMD:
		scadVariantSuffix += "+scad20261031";
		break;
	default:
		throw new Error(`Unrecognized openScadCmd: '${openScadCmd}'`);
	}
	
	const openScadFeaturesEnabled = normalizeFeatureList([
		...implicitFeatures,
		...(opts.openScadFeaturesEnabled ?? []),
	]);
	
	for( const feat of openScadFeaturesEnabled ) scadVariantSuffix += '+' + feat;
	
	const outStlPath = `${tempDir}/${partId}-${stlBuilderVersion}${scadVariantSuffix}.stl`;
	const simplifiedStlPath = `${outDir}/${partId}.stl`;
	
	const cameraPositions : {[cameraName:string]: Vec3<number>} = {...opts.cameraPositions ?? {}};
	if( opts.cameraPosition ) cameraPositions['default'] = opts.cameraPosition;

	const partTefPath = `${outDir}/${partId}.tef`;

	let inConfigFile : FilePath | undefined;
	if( opts.presetName != undefined ) {
		const m = /^(.*?)\.scad$/.exec(opts.inScadFile);
		if( m != null ) {
			inConfigFile = `${m[1]}.json`;
		}
	}

	const rotation = opts.imageRotation ?? 0;
	const rotPart = rotation != 0 ? `-rot${opts.imageRotation}` : '';
	const palSizePart = paletteSize == 36 ? '' : `-${paletteSize}color`;
	
	const crushSizes = [1024, 512, 384, 256, 128];
	const crushedPngBuildRules : {[targetName:string]: BuildRule}= {};
	
	const imageSize = opts.imageSize ?? [256, 256];
	

	const prereqs = [];
	prereqs.push(opts.inScadFile);
	if( inConfigFile != undefined ) prereqs.push(inConfigFile);
	
	const renderedPngRules : {[k:string]: BuildRule}= {};
	const simplifiedPngPaths : FilePath[] = [];
	for( const cameraName in cameraPositions ) {
		const cameraPos = cameraPositions[cameraName];
		const preferredPngPath = `${tempDir}/${partId}-${crushPngBuilderVersion}${scadVariantSuffix}-cam${cameraPos.join('x')}${rotPart}${palSizePart}.${imageSize.join('x')}.png`;
		const renderedPngPath = `${tempDir}/${partId}-${renderPngBuilderVersion}${scadVariantSuffix}-cam${cameraPos.join('x')}.${renderSize.join('x')}.png`;
		const simplifiedPngPath = `${outDir}/${partId}${cameraName == 'default' ? '' : `-${cameraName}`}.png`;
		
		simplifiedPngPaths.push(simplifiedPngPath);

		for( const _size of crushSizes ) {
			const size = [_size, _size];
			const crushedPngPath = `${tempDir}/${partId}-${crushPngBuilderVersion}${scadVariantSuffix}-cam${cameraPos.join('x')}${rotPart}${palSizePart}.${size.join('x')}.png`;
			crushedPngBuildRules[crushedPngPath] = {
				prereqs: [renderedPngPath],
				invoke: async (ctx:BuildContext) => {
					// await mkdir(tempDir);
					await mkRoom(ctx.targetName);
					await run(magickCommand(renderedPngPath, rotation, _size, ctx.targetName, {
						paletteSize: paletteSize
					}));
					await run({argv: ["x:Readonlify", ctx.targetName]});
				}
			};
		}
		
		renderedPngRules[renderedPngPath] = {
			prereqs,
			invoke: async (ctx:BuildContext) => {
				await optionsCheck();
				const exists = await fileExists(ctx.targetName);
				if( exists && !onScadOutputExists(ctx.targetName) ) return;
				
				await mkRoom(ctx.targetName);
				await run(openscadCommand({
					openScadCmd,
					openScadFeaturesEnabled,
					inScadPath: opts.inScadFile,
					inConfigPath: inConfigFile,
					presetName: opts.presetName,
					outPngPath: ctx.targetName,
					cameraPosition: cameraPos,
					renderSize: renderSize
				}));
			},
		};
		
		renderedPngRules[simplifiedPngPath] = {
			prereqs: [preferredPngPath, "make.ts"],
			async invoke(ctx:BuildContext) {
				await mkRoom(ctx.targetName);
				await run({argv:["x:Hardlink", ctx.prereqNames[0], ctx.targetName]});
			}
		};
	}
	
	return {
		[outStlPath]: {
			prereqs,
			invoke: async (ctx:BuildContext) => {
				await optionsCheck();
				const exists = await fileExists(ctx.targetName);
				if( exists && !onScadOutputExists(ctx.targetName) ) return;
				
				await mkRoom(ctx.targetName);
				await run(openscadCommand({
					openScadCmd,
					openScadFeaturesEnabled,
					inScadPath: opts.inScadFile,
					inConfigPath: inConfigFile,
					presetName: opts.presetName,
					outStlPath: ctx.targetName,
				}));
			},
		},
		...renderedPngRules,
		...crushedPngBuildRules,
		[simplifiedStlPath]: {
			prereqs: [outStlPath],
			async invoke(ctx:BuildContext) {
				await mkRoom(ctx.targetName);
				await run({argv:["x:Hardlink", ctx.prereqNames[0], ctx.targetName]});
			}
		},
		[partTefPath]: {
			// And inConfigFile, but I don't want it to fail if that doesn't exist. :-/
			prereqs: [simplifiedStlPath, ...simplifiedPngPaths, "make.ts"],
			async invoke(ctx:BuildContext) {
				const [stlUrn, ...pngUrns] = await Promise.all([simplifiedStlPath, ...simplifiedPngPaths].map(p => hashFile(p, BITPRINT_ALGORITHM)));
				// TODO: Fix so that the openscad-rendering-refs get askmldlaksmdklj
				let descriptionFromConfig:string|undefined = undefined;
				let commentsFromConfig:string[] = [];
				if( inConfigFile != undefined ) {
					// console.log(`# Attempting to read ${inConfigFile} for description...`);
					const configText = await readTextFile(inConfigFile);
					// if(configText == undefined ) console.log("# No config text");
					const config:any = JSON.parse(configText);
					// if( config == undefined ) console.log("# No config");
					// console.log("# Config: ", config );
					const partConfig = config?.parameterSets?.[partId];
					if( partConfig ) {
						// console.log(`# Part config: ${JSON.stringify(partConfig)}`);
						descriptionFromConfig = partConfig.description;
						if( Array.isArray(partConfig.comments) ) commentsFromConfig = partConfig.comments;
					}
				}
				const description = descriptionFromConfig?.replaceAll('"','-inch') ?? "...";
				const bodyText = commentsFromConfig.map(c => `${c}\n`).join('');
				
				await mkRoom(ctx.targetName);
				using writeStream = await Deno.open(ctx.targetName, {write:true, createNew:true});
				const textEncoder = new TextEncoder;
				await writeStream.write(textEncoder.encode(
					`=part ${partId}\n`+
					`short-description: ${description}\n`+
					`stl-file: ${partId}.stl\t${stlUrn}\n`
				));
				for( let i=0; i<simplifiedPngPaths.length; ++i ) {
					const pngPath = simplifiedPngPaths[i];
					const pngBasename = basename(pngPath);
					const pngUrn = pngUrns[i];
					await writeStream.write(textEncoder.encode(
						`openscad-rendering-ref: http://picture-files.nuke24.net/uri-res/raw/${pngUrn}/${pngBasename}\n`
					));
				}
				await writeStream.write(textEncoder.encode("\n" + bodyText));
			}
		},
		[partId]: brAlias([simplifiedStlPath, ...simplifiedPngPaths, partTefPath]),
	};
}

/** Build rules for multiple presets (and otherwise same settings) for one .scad */
function multiOsdBuildRules(inScadFile:FilePath, partIds:string[], opts:{
	openScadCmd?: OpenSCADCmd,
	openScadFeaturesEnabled?: OpenSCADFeatureName[],
	cameraPosition?: Vec3<number>,
	cameraPositions?: {[cameraName:string]: Vec3<number>},
	renderSize?: Vec2<number>,
	imageRotation?: number,
	imageSize?: Vec2<number>,
	paletteSize?: number,
}={}) : {[targetName:string]: BuildRule} {
	return flattenObj(partIds.map(partId => osdBuildRules(partId, {
		inScadFile,
		presetName: partId,
		...opts
	})));
}

type ResourceRef =
	{ kind: "content-urn", urn: string } |
	{ kind: "remote-url", url: string } |
	{ kind: "local-file", path: FilePath };

/**
 * Parses an S0039 'resource name' (see the rules linked there at
 * ../Scratch38-S0039/README.md#resource-names); unlike S0039 we're not
 * interactive, so '-' and empty string are errors.
 */
function decodeResourceName(ref:string) : ResourceRef {
	if( ref == "" ) throw new Error("Empty resource name");
	if( ref == "-" ) throw new Error("Resource name '-' (stdin/stdout) is meaningless in a build rule");
	if( /^[a-zA-Z][a-zA-Z0-9+\-.]*:/.test(ref) ) {
		// A single letter before the colon, lower- or upper-case, can't be
		// an RFC scheme; if it's followed by a slash it's a Windows drive:
		if( /^[A-Za-z]:[\\/]/.test(ref) ) return { kind: "local-file", path: normalizeLocalPath(ref) };
		if( ref.startsWith("urn:") ) {
			if( /^urn:bitprint:[A-Za-z2-7]{32}\.[A-Za-z2-7]{39}$/.test(ref) ) {
				return { kind: "content-urn", urn: ref };
			}
			throw new Error(`Only urn:bitprint is fetchable in a build rule; got '${ref}'`);
		} else if( ref.startsWith("file:") ) {
			// file:///path drops the empty-authority 'localhost':
			return { kind: "local-file", path: normalizeLocalPath(ref.substring("file:".length).replace(/^\/\/(localhost)?/,'')) };
		} else if( ref.startsWith("http:") || ref.startsWith("https:") ) {
			return { kind: "remote-url", url: ref };
		} else {
			throw new Error(`Unrecognized URI scheme in resource name '${ref}' (supported: urn:bitprint, http, https, file)`);
		}
	}
	// Anything else -- even colons in weird places -- is a file path:
	return { kind: "local-file", path: normalizeLocalPath(ref) };
}

/** Canonical build-target spelling: './'-prefixed == bare, so one file is one graph node. */
function normalizeLocalPath(path:string) : FilePath {
	path = path.replaceAll('\\','/');
	return path.startsWith("./") ? path.substring(2) : path;
}

/** Ref mangled into a Windows-safe filename fragment; '-' before the extension is dropped. */
function resourceRefFilePart(ref:string) : string {
	return '-' + ref.replaceAll(':', '-').replaceAll('/', '-').replaceAll('\\', '-').replace(/-(?=\.[^.\/\\]+$)/, '');
}

type FromSTLOpts = {
	openScadCmd?: OpenSCADCmd,
	openScadFeaturesEnabled?: OpenSCADFeatureName[],
	cameraPosition?: Vec3<number>,
	cameraPositions?: {[cameraName:string]: Vec3<number>},
	renderSize?: Vec2<number>,
	imageRotation?: number,
	imageSize?: Vec2<number>,
	paletteSize?: number,
};

/**
 * Similar to osdBuildRules, but sources the geometry from an existing STL
 * (resource name: URI or path) via a generated one-line STL-importing .scad
 * in `${outDir}/.temp`; local files are prereqs in place,
 * so they can themselves be build targets.
 */
function fromStlBuildRules(partId:string, stlRef:string, opts:FromSTLOpts={}) : {[targetName:string]: BuildRule} {
	const outDir = outDirForPartId(partId);
	const tempDir = `${outDir}/.temp`;
	const ref = decodeResourceName(stlRef);
	
	// The ref in the cached filename means swapping stlRef rebuilds rather
	// than trusting a stale file; only same-URL content changes slip past.
	// (URNs' embedded '.' doesn't read as an extension; append one.)
	const refExt = /\.[A-Za-z0-9]{1,5}$/.test(basename(stlRef)) ? '' : '.stl';
	const fetchedStlPath = ref.kind == "local-file" ? ref.path : `${tempDir}/${partId}${resourceRefFilePart(stlRef)}${refExt}`;
	const archiveStlPath = `${outDir}/${partId}.stl`;
	const generatedScadPath = `${tempDir}/${partId}-${fromStlBuilderVersion}.scad`;
	
	// A local ref may already be the archive output; then the rule below
	// must be dropped, not overridden: any rule there -- even a self-
	// hardlink -- cycles (archive.stl -> wrapper.scad -> archive.stl),
	// which the builder deadlocks on.  Remote refs land in .temp, so
	// they can't self-collide.
	const refIsOwnOutput = ref.kind == "local-file" && fetchedStlPath == archiveStlPath;
	
	const rules : {[targetName:string]: BuildRule} = {};
	
	if( ref.kind != "local-file" ) {
		rules[fetchedStlPath] = {
			targetType: "file",
			description: `Fetch ${stlRef}`,
			prereqs: ["make.ts"],
			async invoke(ctx:BuildContext) {
				await mkRoom(ctx.targetName);
				const url = ref.kind == "content-urn" ?
					// The trailing filename is decorative; the resolver serves by hash.
					`${URI_RES_RAW_BASE}/${encodeURIComponent(ref.urn)}/${basename(ctx.targetName)}` :
					ref.url;
				const res = await fetch(url);
				if( !res.ok ) {
					throw new Error(`Failed to fetch ${stlRef} for ${partId}: ${res.status} ${res.statusText} (${url})`);
				}
				// Write to a scratch name, verify, then rename, so a
				// crash/truncation mid-download can never leave a bad
				// file at the target for future runs to trust.
				const tmpPath = `${ctx.targetName}.partial-${Date.now()}`;
				{
					using outFile = await Deno.open(tmpPath, {write:true, create:true, truncate:true});
					// pipeTo closes (and thus flushes) the writable on completion:
					await res.body!.pipeTo(outFile.writable);
				}
				if( ref.kind == "content-urn" ) {
					// Disagreeing with the URN?  Fail rather than archive lies.
					const actualUrn = await hashFile(tmpPath, BITPRINT_ALGORITHM);
					const expectedUrn = BITPRINT_ALGORITHM.getUrn(BITPRINT_ALGORITHM.decodeUrn(ref.urn));
					if( actualUrn != expectedUrn ) {
						await unlink(tmpPath);
						throw new Error(`Fetched STL for ${partId} hashes to ${actualUrn}, expected ${expectedUrn}`);
					}
				}
				await Deno.rename(tmpPath, ctx.targetName);
			},
		};
	}
	
	rules[generatedScadPath] = {
		targetType: "file",
		description: `Generate ${partId}.scad wrapper importing ${stlRef}`,
		// For local files, this prereq *is* the STL: if it's built by
		// another rule, building this wrapper builds it first.
		prereqs: [fetchedStlPath, "make.ts"],
		async invoke(ctx:BuildContext) {
			await mkRoom(ctx.targetName);
			// Relative to the wrapper (bare filename for siblings); absolute
			// when no shared base can be proven.
			const importPath = relativePath(ctx.targetName, fetchedStlPath).replaceAll('\\','/');
			await Deno.writeTextFile(ctx.targetName,
				`// Generated by fromStlBuildRules in make.ts; imports ${stlRef}\n`+
				`import("${importPath}");\n`
			);
		},
	};
	
	// osd's rule here would re-render the .scad through OpenSCAD to
	// reproduce bits we already have, lossily.  Hardlink the source
	// instead.  (Wrapper .scad remains, for the PNG renders; a
	// refIsOwnOutput key gets dropped again below.)
	const stlOverride : {[targetName:string]: BuildRule} = {
		[archiveStlPath]: {
			targetType: "file",
			description: `Hardlink ${stlRef} in place of an OpenSCAD STL export`,
			prereqs: [fetchedStlPath, "make.ts"],
			async invoke(ctx:BuildContext) {
				await mkRoom(ctx.targetName);
				await run({argv: ["x:Hardlink", ctx.prereqNames[0], ctx.targetName]});
			}
		},
	};
	
	const osdRules = osdBuildRules(partId, {
		...opts,
		inScadFile: generatedScadPath,
		tempDir,
	});
	// stlOverride must be last: ${archiveStlPath} is the one key it
	// shares with osdRules, and ours is the rule we want.
	// We only ever mutate `allRules`, which this statement creates;
	// osdRules is left untouched, as it isn't ours to modify.
	const allRules = {...rules, ...osdRules, ...stlOverride};
	// Don't generate a build rule for the STL if it's the input!
	if( refIsOwnOutput ) delete allRules[archiveStlPath];
	return allRules;
}

function multiFromStlBuildRules(namesToStlUrns:{[name:string]: string}, opts:FromSTLOpts={}) : {[targetName:string]: BuildRule} {
	const allRules : {[targetName:string]: BuildRule} = {}
	for( const name in namesToStlUrns ) {
		const subRules = fromStlBuildRules(name, namesToStlUrns[name], opts);
		for( const tn in subRules ) allRules[tn] = subRules[tn];
	}
	return allRules;
}

//// Test-runner bodies for the run-* phony targets

/** The "run-openscad-tests" phony-target body */
async function runScadTests(_ctx:BuildContext) {
	// (Replaces test.bat's find -exec dance, which could never
	// actually signal failure.)
	const scadPaths:string[] = [];
	async function scan(dir:FilePath) {
		for await( const e of Deno.readDir(dir) ) {
			if( e.name.endsWith('.scad') ) scadPaths.push(`${dir}/${e.name}`);
		}
	}
	// (test.bat's '-not -path ./2023/lib/*' was moot: 2023/test
	// has no subdirectories; add recursion here if that changes.)
	await scan("2023/test");
	if( scadPaths.length == 0 ) throw new Error("No .scad test files found under 2023/test");
	// resolve all commands first: bad directives fail the run up-front
	const jobs : [OpenSCADCmd,FilePath][] = [];
	for( const scadPath of scadPaths.sort() ) {
		const directives = await fetchScadFileDirectives(scadPath);
		jobs.push([selectOpenscadCommand(directives, (msg) => console.warn(`WARN: ${scadPath}: ${msg}`)), scadPath]);
	}
	let failures = 0;
	for( const [cmd, scadPath] of jobs ) {
		// Resolve +Manifold/+CGAL aliases to base exe + engine
		// flags (osdBuildRules gets this via its own mapping):
		const { openScadCmd, implicitFeatures } = toBaseScadCmdAndImplicitFeatures(cmd);
		const outFile = `test-output-${basename(scadPath)}.stl`;
		try {
			await run({argv: [
				openScadCmd, "--hardwarnings",
				...implicitFeatures.flatMap(f => featureArgsFor(openScadCmd, f)),
				"--render=useless-render-argument", // see openscadCommand
				"--export-format=binstl",
				"-o", outFile, scadPath,
			]}, {quiet:true});
		} catch( e ) {
			++failures;
			console.error(`ERROR EVALUATING ${scadPath} (${cmd}): ${(e as Error).message}`);
		} finally {
			await unlink(outFile);
		}
	}
	console.log(`${scadPaths.length - failures} evaluated cleanly, ${failures} failed`);
	if( failures > 0 ) throw new Error(`${failures} of ${scadPaths.length} test .scad files failed to evaluate`)
}

/** The "run-option-self-tests" phony-target body */
async function runOptionSelfTests(_ctx:BuildContext) {
	const warns : string[] = [];
	const warn = (m:string) => { warns.push(m); };
	// (check takes sync or async fns; errors propagate to fail the target)
	const check = async(name:string, fn:() => unknown|Promise<unknown>) => {
		try { await fn(); console.log(`  PASS ${name}`); }
		catch( e ) { throw new Error(`Self-test '${name}' failed: ${(e as Error).message}`); }
	};
	const dirs = (line:string) => parseScadDirectives(`// tog-scad-directives: ${line}`).directives!;
	// (These use the *real* FrenchCleat/OvalNut0 headers deliberately:
	// they double as canaries that the annotated evidence stays in place.)
	await check("pin honored", () => {
		if( selectOpenscadCommand(dirs("openscad=x:OpenSCAD20261031Com"),warn) != OPENSCAD20261031_CMD ) throw new Error("wrong pick");
	});
	await check("default when unmarked", () => {
		if( selectOpenscadCommand(null,warn) != DEFAULT_OPENSCAD_CMD ) throw new Error("wrong pick");
	});
	await check("speed:fast + manifold requirement", () => {
		// Without the preference the alphabetically-first qualifier
		// (2024+Manifold) wins; with it, rank-3 2026+Manifold.
		// (Sort -- not table order -- makes this stable.)
		if( selectOpenscadCommand(dirs("requires=csg-engine:manifold"),warn) != OPENSCAD2024_MANIFOLD_CMD ) throw new Error("wrong order-pick");
		if( selectOpenscadCommand(dirs("requires=csg-engine:manifold; prefers=speed:fast"),warn) != OPENSCAD2026_MANIFOLD_CMD ) throw new Error("wrong rank-pick");
	});
	await check("pin contradicted by requires -> error", () => {
		let threw = false;
		try { selectOpenscadCommand(dirs("openscad=x:OpenSCAD202101Com; requires=csg-engine:manifold"),warn); } catch(_e) { threw = true; }
		if( !threw ) throw new Error("expected contradiction error");
	});
	await check("complex-list pin contradiction caught (the FrenchCleat hazard)", () => {
		// Only 2021.01 honors complex-list parameters; a 2024 pin
		// that requires them must fail at selection rather than
		// silently render defaults:
		let threw = false;
		try { selectOpenscadCommand(dirs("openscad=x:OpenSCAD20240727Com; requires=complex-list-parameters"),warn); } catch(_e) { threw = true; }
		if( !threw ) throw new Error("expected contradiction error");
	});
	await check("complex-list requirement selects 2021", () => {
		if( selectOpenscadCommand(dirs("requires=complex-list-parameters"),warn) != OPENSCAD202101_CMD ) throw new Error("wrong pick");
	});
	await check("preference alone doesn't override the default", () => {
		if( selectOpenscadCommand(dirs("prefers=speed:fast"),warn) != DEFAULT_OPENSCAD_CMD ) throw new Error("wrong pick");
	});
	await check("unknown required feature -> error", () => {
		let threw = false;
		try { selectOpenscadCommand(dirs("requires=csg-engine:quantum"),warn); } catch(_e) { threw = true; }
		if( !threw ) throw new Error("expected unknown-feature error");
	});
	await check("unknown preference -> warned, not fatal", () => {
		selectOpenscadCommand(dirs("prefers=speed:lightspeed"),warn);
		if( !warns.some(w => w.includes('speed:lightspeed')) ) throw new Error("no warning emitted");
	});
	await check("verifyScadFileDirectives: pure contract check", () => {
		const profile = (fs:string[]) => ({ features: fs, speedRank: 1 });
		verifyScadFileDirectives("f", "x:A" as OpenSCADCmd, profile(["a"]), { pin:"x:A", requires:["a"], prefers:[] });
		verifyScadFileDirectives("f", "x:A" as OpenSCADCmd, profile([]), null); // no header passes
		let threw = 0;
		try { verifyScadFileDirectives("f", "x:B" as OpenSCADCmd, profile(["a"]), { pin:"x:A", requires:[], prefers:[] }); } catch(_e) { ++threw; }
		try { verifyScadFileDirectives("f", "x:B" as OpenSCADCmd, profile([]), { requires:["a"], prefers:[] }); } catch(_e) { ++threw; }
		if( threw != 2 ) throw new Error(`expected pin+requires failures, got ${threw}`);
	});
	await check("getScadFileDirectivesChecker: wired, memoized, re-raising", async () => {
		const pair = getScadFileDirectivesChecker("2023/french-cleat/FrenchCleat.scad", OPENSCAD2024_MANIFOLD_CMD);
		if( pair() !== pair() ) throw new Error("verdict not shared");
		for( const _pass of [1,2] ) { // rejection re-raised per await
			let threw = false;
			try { await pair(); } catch(_e) { threw = true; }
			if( !threw ) throw new Error("expected contradiction");
		}
	});
	await check("fetchScadFileDirectives: one shared read per file", async () => {
		// (cache identity, plus a canary that the annotated evidence
		// FrenchCleat/OvalNut0 headers still say what the checks assume):
		const fc = "2023/french-cleat/FrenchCleat.scad";
		if( fetchScadFileDirectives(fc) !== fetchScadFileDirectives(fc) ) throw new Error("reads not shared");
		if( !(await fetchScadFileDirectives(fc))?.requires.includes("complex-list-parameters") ) throw new Error("FrenchCleat canary");
		if( !(await fetchScadFileDirectives("2023/experimental/OvalNut0.scad"))?.requires.includes("csg-engine:manifold") ) throw new Error("OvalNut0 canary");
		if( await fetchScadFileDirectives(`print-archive/p19xx/.temp/missing-${Deno.pid}.scad`) !== null ) throw new Error("missing file should resolve null");
	});
	await check("backend aliases map to base+per-build flags", () => {
		// toBaseScadCmdAndImplicitFeatures + featureArgsFor, i.e.
		// what actually lands in argv (sweep and recipes share it):
		const { openScadCmd, implicitFeatures } = toBaseScadCmdAndImplicitFeatures(OPENSCAD2026_CGAL_CMD);
		if( openScadCmd != OPENSCAD20261031_CMD || implicitFeatures.join() != "cgal" ) throw new Error("alias mapping");
		const argvOf = (cmd:BaseOpenSCADCmd, feats:string[]) =>
			openscadCommand({ openScadCmd: cmd, inScadPath: "t.scad", openScadFeaturesEnabled: feats }).argv.join(' ');
		if( !argvOf(OPENSCAD20261031_CMD,["manifold"]).includes("--backend Manifold") ) throw new Error("2026 manifold flag");
		if( !argvOf(OPENSCAD20261031_CMD,["cgal"]).includes("--backend CGAL") ) throw new Error("2026 cgal flag");
		if( !argvOf(OPENSCAD20240727_CMD,["manifold"]).includes("--enable manifold") ) throw new Error("2024 manifold flag");
		if( argvOf(OPENSCAD20240727_CMD,["cgal"]).includes("--backend") ) throw new Error("2024 cgal needs no flag");
		if( argvOf(OPENSCAD20261031_CMD,[]).includes("--backend") ) throw new Error("plain 2026 unpinned");
		if( argvOf(OPENSCAD20261031_CMD,["manifold"]).includes("--enable") ) throw new Error("2026 '--enable manifold' would warn+fail");
	});
	await check("collectively-unsatisfiable requires -> error", () => {
		// Both known, no single provider; must not fall back to
		// the default and silently render defaults (review B):
		let threw = false;
		try { selectOpenscadCommand(dirs("requires=csg-engine:manifold, complex-list-parameters"),warn); } catch(_e) { threw = true; }
		if( !threw ) throw new Error("expected no-provider error");
	});
	console.log(`run-option-self-tests: all checks passed (${warns.length} expected warning(s))`)
}

/** The "run-build-tests" phony-target body */
async function runBuildTests(_ctx:BuildContext) {
	// (run-option-self-tests runs in-process -- no env/binary needs --
	// so it's cheap insurance here rather than only on demand:)
	await builder.build("run-option-self-tests", _ctx);
	await run({argv: [Deno.execPath(), "test", "--allow-read", "--allow-write", "--allow-env", "make.io.test.ts", "src/lib/ts"]})
}

/**
 * Generate a list of IDs of the form prefix + decimal-encoded integer
 * for the given prefix and numbers between (inclusive) start and end
 * e.g. partIdRange("p", 10, 13) = ["p10","p11","p12","p13"]
 */
function partIdRange(pfx:string, start:number, end:number) : string[] {
	const partIds : string[] = [];
	for( let i = start; i <= end; i++ ) partIds.push(pfx+i);
	return partIds;
}

//// Other target dictionary generation helpers

const p186xPartIds = partIdRange("p",1861,1869);
const p186xBuildRules = flattenObj(map(
	p186xPartIds,
	partId => {
		return osdBuildRules(partId, {
			inScadFile: "2023/french-cleat/FrenchCleat.scad",
			presetName: partId,
			cameraPosition: [-10,-10,+10],
		})
	},
));

const p187xFcPartIds = partIdRange("p",1873,1879);
const p187xFcBuildRules = flattenObj(map(
	p187xFcPartIds,
	partId => {
		return osdBuildRules(partId, {
			inScadFile: "2023/french-cleat/HollowFrenchCleat1.scad",
			presetName: partId,
			cameraPosition: [-10,-10,+10],
			imageSize: [512,512],
		})
	},
));

const p190xPartIds = partIdRange("p",1901,1909);
const p190xBuildRules = flattenObj(map(
	p190xPartIds,
	partId => {
		return osdBuildRules(partId, {
			inScadFile: "2023/french-cleat/FrenchCleat.scad",
			presetName: partId,
			cameraPosition: [-10,-10,-10],
		})
	},
));

const p192xPartIds = partIdRange("p",1921,1939);
const p192xBuildRules = flattenObj(map(
	p192xPartIds,
	partId => {
		const num = +partId.substring(1);
		return osdBuildRules(partId, {
			inScadFile: "2023/gridbeam/ChunkBackBeam1.scad",
			presetName: partId,
			cameraPosition: [20,-20,-20],
			imageSize: num > 1932 ? [512,512] : num > 1927 ? [384,384] : [256,256],
		})
	},
));

//// Some conventional camera positions

// For 'classic' Threads2 renderings
const DEFAULT_THREADS2_CAMERA_POSITION : Vec3<number> = [-60,-120, 140];
const DEFAULT_THREADS2_TOP_BOTTOM_CAMERA_POSITIONS : {[cameraName:string]: Vec3<number>} = {
	top   : [-60,-120, 140],
	bottom: [-60,-120,-140],
};

//// The Builder

const builder = new Builder({
	mtimeFunction: mtimeWithBuiltMarkers,
	rules: {
		// Test targets first; part recipes keep piling up at the end.
		"run-openscad-tests": {
			targetType: "phony",
			description: "Evaluate every .scad under 2023/test with --hardwarnings",
			invoke: runScadTests,
		},
		"run-option-self-tests": {
			targetType: "phony",
			description: "Exercise directives parsing/selection without running OpenSCAD",
			invoke: runOptionSelfTests,
		},
		"run-build-tests": {
			targetType: "phony",
			description: "Run the make.ts/pathutil Deno tests",
			invoke: runBuildTests,
		},
		"run-tests": brAlias(["run-openscad-tests", "run-build-tests"]),
		...multiOsdBuildRules("2023/board-clip/OuterAngleJig-v2.scad", [
			"p1162", "p1164", "p1165", "p1210", "p1211",
		], {
			cameraPosition: [112.5, -400, 225],
			imageSize: [384, 384],
			paletteSize: 63,
		}),
		...multiOsdBuildRules("2023/hook/SimpleJHook1.scad", [
			"p1325", "p1347", "p1349", "p1761", "p2472",
		], {
			cameraPosition: [-80, 80, 120],
			imageSize: [256,256],
			paletteSize: 63,
		}),
		...multiFromStlBuildRules({
			"p1327-from-stl": "urn:bitprint:7LH6242G7ZVEKXNWQSYYUXDED3G4H2L2.GIEYDJVPWNGDO3U76TOHW3IGHJPZMQLQFJ4PCUA",
			"p1328-from-stl": "urn:bitprint:LOA6ZUXPVUPZUFTHIROHUQACGW4PDU2E.CSB4Y5R4NU6EJYFJIYDN5F5HL6BDA2KMDJBPZXY",
			"p1332-from-stl": "urn:bitprint:WYW5TFZCO5V4GSM7VPN4GINH6ELLGQOA.DAL4DX3BESOJIFC5JZPTWVZKWW37EN2GZFILRIY",
			"p1462-from-stl": "urn:bitprint:DCH4HKHPJWUF2GZCVBCF2SVH6XJCVFL6.O2VOYVVX7CQ4RYI57CWTMEQUKAR5LHVAKMXXULY",
		}, {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPositions: {
				"default": [-15,-20, 20],
				"alt"    : [-15, -5, 20],
			},
			imageSize: [256,256],
			paletteSize: 128
		}),
		...osdBuildRules("p1346", {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Only because OpenSCAD 2021 takes forever!
			inScadFile: "2023/square/Square1.scad",
			cameraPosition: [ 100,-100, 150],
			imageSize: [512,512],
			paletteSize: 64
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat.scad", [
			...partIdRange("p",1711,1719),
			...partIdRange("p",2260,2269),
			...partIdRange("p",2271,2279),
		], {
			openScadCmd: OPENSCAD202101_CMD, // file's tog-scad-directives requires complex-list-parameters
			// The p17xxs were made without the help of this makefile,
			// so I have to guess where the camera was.
			// Well, actually, I like the shading better if it's flipped:
			cameraPosition: [ 100, 100, 150],
			imageSize: [512,512],
			paletteSize: 64
		}),
		"p226x": brAlias(partIdRange("p",2260,2269)),
		"p227x": brAlias(partIdRange("p",2271,2279)),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2142","p2143","p2145","p2146","p2148","p2159",
			"p2190","p2191","p2192","p2199",
			"p2201","p2202","p2203","p2204","p2205","p2206","p2207","p2208","p2209",
			"p2316","p2317",
		], {
			cameraPosition: DEFAULT_THREADS2_CAMERA_POSITION,
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2628", "p2662",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: DEFAULT_THREADS2_CAMERA_POSITION,
			imageSize: [512,512],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2193","p2194","p2195","p2196",
		], {
			cameraPosition: [ 60, 120, 140],
			imageSize: [512,512],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/bowtie/RoundBowtie0.scad", ["p1857","p2109","p2112","p2182"], {
			cameraPosition: [-20,-20, 30],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...osdBuildRules("p1859", {
			inScadFile: "2023/experimental/ThreadTest2.scad",
			presetName: "p1859",
			imageSize: [512,512],
		}),
		...p186xBuildRules,
		"p186x": brAlias(p186xPartIds),
		...p187xFcBuildRules,
		"p187x": brAlias(p187xFcPartIds),
		...osdBuildRules("p1880", {
			inScadFile: "2023/french-cleat/FrenchCleat.scad",
			presetName: "p1880",
			cameraPosition: [20,50,+50],
			imageSize: [256,256],
		}),
		...osdBuildRules("p1896", {
			inScadFile: "2023/gridbeam/ChunkBackBeam1.scad",
			presetName: "p1896",
			cameraPosition: [-20,20,-30],
			imageSize: [512,512],
		}),
		...osdBuildRules("p1897", {
			inScadFile: "2023/gridbeam/ChunkBackBeam1.scad",
			presetName: "p1897",
			cameraPosition: [-20,-20,-30],
			imageSize: [512,512],
		}),
		...osdBuildRules("p1898", {
			inScadFile: "2023/experimental/p1898.scad",
			cameraPosition: [-15,-20,30],
			imageSize: [512,512],
		}),
		...osdBuildRules("p1913", {
			inScadFile: "2023/experimental/Pi4Holder1.scad",
			cameraPosition: [10,-20,20],
			imageSize: [512,512],
		}),
		"p188x": brAlias(["p1880"]),
		...p190xBuildRules,
		"p190x": brAlias(p190xPartIds),
		...p192xBuildRules,
		"p1920": brAlias(partIdRange('p',1921,1939)),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat.scad", [
			"p1916", "p2638",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				default: [ 100, 100, 150],
				bottom : [ -20, -20, -30],
			},
			imageSize: [512,512],			
		}),
		...multiOsdBuildRules("2023/experimental/WSTYPE201630Nub1.scad", ["p1917"], {
			cameraPosition: [ 20, 20, 20],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/experimental/WSTYPE201630Nub1.scad", ["p1919"], {
			cameraPosition: [ 10, 20, 5],
			imageSize: [256, 256],
		}),
		...osdBuildRules("p1941", {
			inScadFile: "2023/panel/WSTYPE201630Plate1.scad",
			presetName: "p1940",
			cameraPosition: [-20, -20, 20],
			imageSize: [512, 512],
		}),
		...osdBuildRules("p1942", {
			inScadFile: "2023/phone-holder/MiniPCHolder1.scad",
			cameraPosition: [-10, -20, 20],
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat.scad", ["p2333","p1943"], {
			// Similar perspective to p165x: http://picture-files.nuke24.net/uri-res/raw/urn:bitprint:434G5TB3POPCU6EN4XDL5U4BMFSLZ5EY.TLGMRPMX6ARKDRBFUSJH37IODHTF5H25EA3DQQI/p165x.html
			cameraPosition: [20,20,20],
			imageSize: [512,512],			
		}),
		...multiOsdBuildRules("2023/phone-holder/Midblock2.scad", ["p1944","p1945","p1946","p1948","p1949"], {
			cameraPosition: [ 20, 20, 20],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/phone-holder/FrontPanel2.scad", ["p1947"], {
			cameraPosition: [ 15,-20, 20],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat.scad", [
			"p1951","p1952","p1953","p1967","p1968",
			"p2288","p2289",
		], {
			// FC (and gridrail) testers
			cameraPosition: [ 20, 20, 20],
			imageSize: [256,256],
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleatCrossSection.scad", ["p1427","p1489","p1954","p1955","p1956"], {
			cameraPosition: [ 20, 20, 20],
			imageSize: [256,256],
		}),
		...multiOsdBuildRules("2023/gridbeam/Gridrail2.scad", [
			"p1957","p1958","p2244","p2245","p2247",
			"p2437","p2438",
		], {
			cameraPosition: [-20,-20, 20],
			imageSize: [512,512],
			paletteSize: 128
		}),
		
		...multiOsdBuildRules("2023/phone-holder/BrickHolder1.scad", ["p1297","p1299","p1963"], {
			cameraPosition: [-15,-20, 20],
			imageSize: [256,256],
		}),
		// [2026-11-30]: Let's compare the newly-generated PNGs to ones from already-generated STLs...
		// Yep, they match!  (Color's different, as expected; from-stls are just blue.)
		...fromStlBuildRules("p1297-from-stl", "urn:bitprint:HUQYJKAJGOK5COCQPY6YVKOQJGYDQLN5.JYREMJ4HIHVQ6XGKMRCGP2IKX42YOB4VYKGS7UA", {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			imageSize: [256,256],
			paletteSize: 128
		}),
		...fromStlBuildRules("p1299-from-stl", "urn:bitprint:XIN2MB3AAGUUA36ZPW5FXKRUK6B5WX4H.B45EN5NXDSEHTBIPBGOPTCQ4QMUEJQ2PCJ5LHPA", {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			imageSize: [256,256],
			paletteSize: 128
		}),

		...multiOsdBuildRules("2023/phone-holder/BrickHolder2.scad", ["p1964", "p1965", "p1966"], {
			cameraPosition: [-15,-20, 20],
			imageSize: [256,256],
		}),
		...fromStlBuildRules("p1981", "urn:bitprint:MGKZVCIBPGFPW5JBYWNECGXU4OVLAGJS.COGGMCKBECTOWJHYC2I3IL6N6NJJ37WAFXS4NXI", {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			paletteSize: 128
		}),
		...fromStlBuildRules("p1982", "urn:bitprint:RQWMFCONEY7E2N54DBSC5RLH7LCCIGGZ.HLTKRDPPCKWLPXGSR5JJLOZK3C632DQHYR2FEWQ", {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			paletteSize: 128
		}),
		...fromStlBuildRules("p1983", "urn:bitprint:OM7GXKXPA4SPDPDVMEQDFLENWQGJOMMU.2OX3FWWEHLIRYLHDAUCLGEVD7VXC7NAGJMFNLBA", {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			paletteSize: 128
		}),
		...multiOsdBuildRules("2023/phone-holder/BrickHolder2.scad", [
			"p2067","p2076","p2077","p2323","p2331","p2338","p2379",
			"p2507",
		], {
			cameraPosition: [-15,-20, 20],
			imageSize: [384,384],
			paletteSize: 72
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat.scad", [
			"p1971", "p1972", "p1973", "p1974", "p1975", "p1976", "p1977", "p1978", "p1979",
			"p2210", "p2471",
			// [2026-01-11] note: none of p234x render properly, either using OpenSCAD 2021
			// or OpenSCAD 2024.  See 3DPrintingLog.org#2026-01-11-p234x-stl-troubles and/or
			// the experimental/p234x-take3 branch (x-git-object:2005a5baed69761c2b5f3c06821a5a8a074f5727).
			...partIdRange("p",2340,2349)
		], {
			openScadCmd: "x:OpenSCAD202101Com",
			cameraPosition: [ 20, 20, 20],
			imageSize: [384, 384],
		}),
		"p234x": brAlias(partIdRange("p",2340,2349)),

		...multiOsdBuildRules("2023/hook/Hook2.scad", [
			"p1969","p2334","p2335","p2418",
		], {
			cameraPosition: [-20,-20, 30],
			imageSize: [384, 384],
		}),
		
		...multiOsdBuildRules("2023/hook/Hook3.scad", ["p2068","p2069","p2434"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [20,-20, 30],
			imageSize: [384, 384],
		}),
		
		...multiFromStlBuildRules({
			"p1991-from-stl": "urn:bitprint:HRUCYY3JCQXUI7G36RBV2VI3NR63VALY.77JHPOSDBAFCHKL3XUW3VBOOJJ6PY3UB44ML5LQ",
		}, {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-10,-20, 20],
			imageSize: [512, 512],
			paletteSize: 128
		}),
		...multiOsdBuildRules("2023/spacer/UnistrutMountingWasher1.scad", ["p1992"], {
			cameraPosition: [-10,-20, 20],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/experimental/Clarp2506.scad", ["p1993"], {
			cameraPosition: [-10,-20, 20],
			imageSize: [512, 512],
		}),
		...multiFromStlBuildRules({
			"p1994-from-stl": "urn:bitprint:C364LRIT23I7F2TOOGFU5HIMPRF2WT4G.SYMWX7EOUKOQW6JOYUGMZQY5K4N5XGUR36XIX5A",
		}, {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-20,-10, 20],
			imageSize: [512, 512],
			paletteSize: 128
		}),
		...multiOsdBuildRules("2023/conduit/Clarp2505.scad", [
			"p2001","p2002","p2028",
			"p2436","p2452",
		], {
			cameraPosition: [ 10, 20, 20],
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/conduit/Clurp2507.scad", ["p2003","p2004","p2005"], {
			cameraPosition: [-20,-20, 20],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/conduit/Clarp2508.scad", [
			"p2006","p2007","p2008","p2009","p2013","p2017","p2018",
			"p2427",
		], {
			cameraPosition: [-20,-20, 40],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/conduit/Clarp2508.scad", [
			"p2034","p2036","p2038","p2044","p2046","p2048",
			"p2426","p2429","p2439",
		], {
			cameraPosition: [-20,-20, 40],
			imageRotation: 225,
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/tograck/GX12Breakout1.scad", ["p2010","p2012"], {
			cameraPosition: [-50,-50, 60],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/tograck/TagPanel1.scad", ["p2011","p2020","p2081","p2082"], {
			cameraPosition: [-50,-50, 60],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/tograck/TOGRack2Section0.scad", ["p2014","p2015","p2016","p2027"], {
			cameraPosition: [-40,-50, 80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/tograck/CompHolePanel1.scad", ["p2019"], {
			cameraPosition: [-40,-50, 80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/TinyScreenPanel0.scad", ["p2022","p2023","p2024"], {
			cameraPosition: [-40,-50, 80],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/tograck/CompHolePanel2.scad", ["p2025"], {
			cameraPosition: [-40,-50,-80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/misc/PlantLabel1.scad", ["p2029","p2050"], {
			cameraPosition: [ 40,-50, 80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/QuarterInchRail0.scad", ["p2051", "p2052"], {
			cameraPosition: [ 40, 40, 40],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/togridpile/TGx11.1.scad", [
			"p2053","p2058","p2104","p2105","p2106",
			...partIdRange("p",2252,2256),
			...partIdRange("p",2521,2529),
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // For speed
			cameraPositions: {
				top: [-30,-40, 30],
				bottom: [-30,-40, -30],
			},
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/togridpile/TGx11.1.scad", [
			// Same as p2053 etc, but let's use the faster OpenSCAD
			...partIdRange("p",2581,2589),
			"p2614",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top: [-30,-40, 30],
				bottom: [-30,-40, -30],
			},
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/togridpile/P2054Like.scad", [
			"p2054","p2055","p2056","p2057","p2059","p2060","p2061","p2084",
			"p2233",
		], {
			cameraPosition: [-30,-40, 30],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/panel/FHTVPSPlate1.scad", ["p2062"], {
			cameraPosition: [-30,-40, 50],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/DesiccantHolder0.scad", ["p2063","p2065","p2219"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [20,-40, 60],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/DesiccantHolderCap0.scad", ["p2064","p2066"], {
			cameraPosition: [20,-40, 60],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/WeMosCase0.scad", ["p2070","p2071","p2072","p2089"], {
			cameraPosition: [-60,-40, 40],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/WeMosHeaderHolder0.scad", ["p2073","p2074"], {
			cameraPosition: [-60,-40, 40],
			imageSize: [384,384],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/DesiccantHolder1.scad", ["p2075"], {
			cameraPositions: {
				top    : [  20, -40,  60],
				default: [  20, -40, -30],
			},
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/GX12PortModule0.scad", ["p2078"], {
			cameraPosition: [50, 40, 60],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/ChunkyPlate0.scad", ["p2079","p2080","p2094"], {
			cameraPosition: [-20, -40, 30],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/P1844Like.scad", ["p2083"], {
			cameraPosition: [-20, -40, 40],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/HemisphereHolder1.scad", ["p2087"], {
			cameraPosition: [-30, +40, 40],
			imageSize: [384, 384],
			paletteSize: 96,
		}),
		...multiOsdBuildRules("2023/experimental/tripodishCameraMount0.scad", ["p2086"], {
			cameraPosition: [-40, -30, 30],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/togridpile/TGPSCC0.scad", ["p2088"], {
			cameraPosition: [-40, -30, 50],
			imageSize: [384, 384],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/Bookmark0.scad", ["p2090","p2091"], {
			cameraPosition: [-30, -30, 60],
			imageSize: [384, 384],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/nut/HexKnob0.scad", ["p2092"], {
			cameraPosition: [-30, -30, 60],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/routing-template/MonitorMountRouterJig-v1.scad", ["p2093","p2295"], {
			cameraPosition: [-30, -30, 60],
			imageSize: [384, 384],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/misc/BoreSizer0.scad", ["p2095","p2096"], {
			cameraPosition: [-30, -30, 60],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/nut/MatchfitSlotShover0.scad", ["p2099","p2100","p2101","p2102"], {
			cameraPosition: [ 30, -40, 30],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/french-cleat/FCUnipanel0.scad", ["p2103"], {
			cameraPosition: [-40, -30, 40],
			imageSize: [256, 256],
			paletteSize: 32,
		}),
		...multiOsdBuildRules("2023/togridpile/TOGridPileMinimalBaseplate4.scad", [
			"p2107","p2108","p2110","p2111","p2113","p2117",
			"p2664",
		], {
			cameraPosition: [-40, -30, 60],
			imageSize: [512, 512],
			paletteSize: 32,
		}),
		...multiOsdBuildRules("2023/togridpile/EdgeSpacer0.scad", ["p2114","p2115","p2116"], {
			cameraPosition: [-40, -30, 60],
			imageSize: [256, 256],
			paletteSize: 32,
		}),
		...multiOsdBuildRules("2023/togridpile/MarkerHolder2.scad", ["p2118","p2119","p2120","p2122"], {
			cameraPosition: [-40, -30, 60],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/ChunkBeam-v1.scad", ["p2121","p2126","p2129"], {
			cameraPosition: [-40, -30, 40],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/panel/GX12SolderingHolder0.scad", ["p2123"], {
			cameraPosition: [-30, -40, 40],
			imageSize: [256, 256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/UDPickleJarHolder0.scad", ["p2125"], {
			cameraPosition: [-40, -30, 30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/conduit/Stopper0.scad", ["p2127"], {
			cameraPosition: [-15, -15, 100],
			imageSize: [256, 256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/misc/SieveBlock0.scad", ["p2130","p2131","p2132","p2133","p2134","p2135"], {
			cameraPosition: [-40, -20, 60],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/TwoPartPortLid0.scad", ["p2128","p2141","p2144"], {
			cameraPosition: [-40, -20, 30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/misc/BarCap0.scad", [
			"p2147","p2249","p2250","p2329","p2330",
		], {
			cameraPosition: [10,-20,20],
			imageSize: [256,256],
		}),
		...osdBuildRules("p2150", {
			inScadFile: "2023/experimental/TubePort0.scad",
			cameraPosition: [20,-20,40],
			imageSize: [512,512],
		}),
		...multiOsdBuildRules("2023/experimental/MasonJarLid0.scad", ["p2156"], {
			cameraPosition: [20,-20,40],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/TubePort1.scad", ["p2157","p2158"], {
			cameraPosition: [20,-20,40],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/TubePort1.scad", [
			"p2160","p2485", // Sliced threaded 1+1/4-7 rods with 2 ports
			"p2163","p2168","p2169","p2171","p2176","p2177"
		], {
			cameraPosition: [-20,-30,40],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/GasketizingWasher0.scad", ["p2161","p2162"], {
			cameraPosition: [-20,-30,-30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/WSTYPE4007Rimmogram0.scad", ["p2164","p2165","p2166","p2170"], {
			cameraPosition: [0,0,60],
			imageSize: [512, 512],
			paletteSize: 32,
		}),
		...multiOsdBuildRules("2023/plug/QuarterInchIrrigationPlug0.scad", ["p2172","p2173","p2178"], {
			cameraPosition: [-20,-40,40],
			imageSize: [256,256],
			paletteSize: 32,
		}),
		...multiOsdBuildRules("2023/tograck/CompHolePanel2.scad", ["p2179"], {
			cameraPosition: [-40,-50, 80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/MiniRailPSMount0.scad", ["p2180"], {
			cameraPosition: [-40,-50, 50],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/track/MiniRail2.scad", [
			"p2184","p2185","p2186","p2187","p2188","p2243","p2327",
			"p2462",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Cuz faster
			cameraPosition: [-40,-50, 50],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/board-clip/EdgeDrillJig2.scad", [
			"p2189","p2216","p2217","p2218","p2391",
			"p2431","p2432",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-40,-50, 50],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/ThreadConnector2.scad", ["p2198"], {
			cameraPosition: [-40,-50, 60],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/experimental/ThreadConnector2.scad", [
			"p2211","p2213","p2337","p2383",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60, 120, 140],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/ThreadConnector2.scad", [
			"p2223",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60, 120, 100],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2212", "p2220", "p2234", "p2311", "p2312", "p2314", "p2315", "p2318","p2319",
			"p2320", "p2326",
			"p2408", "p2410",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60, 120, 140],
			imageSize: [512,512],
			paletteSize: 192,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2281", "p2282",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			// Need to get a bit higher on p2282 to show it's a cap
			cameraPosition: [ 60, 120, 200],
			imageSize: [512,512],
			paletteSize: 192,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			// Maybe good camera settings for hex heads
			"p2214","p2215","p2285","p2303","p2304","p2305",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-60, -60, 140],
			imageSize: [512,512],
			paletteSize: 192,
		}),
		...multiOsdBuildRules("2023/experimental/DesiccantHolderLid1.scad", [
			"p2221","p2222",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-60, -60, 140],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/experimental/NutDriver0.scad", [
			"p2224",
		], {
			cameraPosition: [-60, -60, 160],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/hook/SprayBottleHolder0.scad", [
			"p2225","p2226","p2228",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Just because it's faster
			cameraPosition: [-30, -60, 60],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/gridbeam/SmallPlatformBracket0.scad", [
			"p2227"
		], {
			cameraPosition: [-30, -60, 60],
			imageSize: [256,256],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/gridbeam/SmallPlatformBracket1.scad", [
			"p2230"
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Just because it's faster
			cameraPosition: [-30, -60, 0],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/misc/CrudBump0.scad", [
			"p2231","p2232",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Just because it's faster
			cameraPosition: [-30, -60, 60],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/DrillyMcSandCone0.scad", [
			"p2236","p2238",
		], {
			cameraPosition: [-30, -30, 15],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/TubePort0Washer0.scad", [
			"p2237","p2239","p2242",
		], {
			cameraPosition: [-30, -30, 60],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/TubePort0.scad", [
			"p2240","p2241",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // Just because it's faster
			cameraPosition: [-30, -30, 60],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/BarHolder1.scad", [
			"p2248",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-20, -30, 60],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/CylHolder3.scad", [
			"p2280", "p2283", "p2284", "p2286",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30, -30, 30],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/tograck/WeMosPanel2.scad", ["p2287"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-40,-50,-80],
			imageSize: [384, 384],
		}),
		...multiOsdBuildRules("2023/panel/DovetailSlotExtensionPanel1.scad", ["p2292"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-120,-120, 160],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/misc/BroomHandleMender1.scad", ["p2293"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-120,-120, 220],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/tograck/HollowRail0.scad", ["p2294"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-100, 100, 80],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/panel/DovetailSlotExtensionPanel2.scad", ["p2296"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-120,-120, 160],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/CylBooster3.scad", ["p2297","p2298","p2299","p2301","p2302"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30, -30, 30],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/TubePort3.scad", [
			"p2306", "p2488", "p2489",
			"p2627", "p2629", "p2640",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top   : [-30,-30, 30],
				bottom: [-30,-30,-30],
			},
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/TubePort3.scad", [
			"p2633",
		], {
			openScadCmd: OPENSCAD20261031_CMD,
			cameraPositions: {
				top   : [-30,-30, 30],
				bottom: [-30,-30,-30],
			},
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/terrarium/TubePortNut3.scad", [
			"p2307", "p2630",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top   : [-30, -23, 60],
				bottom: [-30, -23, -60],
			},
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/TwoPartPortLid1.scad", ["p2309"], {
			cameraPosition: [0, 0, 60],
			imageSize: [128, 128],
			paletteSize: 16,
		}),
		...multiOsdBuildRules("2023/experimental/ClarpNut0.scad", ["p2313"], {
			cameraPosition: [60, 60, 60],
			imageSize: [384, 384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/P2321Like.scad", ["p2321"], {
			cameraPosition: [-60, -40, 60],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			// Match the perspective of p2321, which p2322 'goes with'
			"p2322",
		], {
			cameraPosition: [-60, -40, 60],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/SegmentedBox0.scad", ["p2324", "p2325"], {
			cameraPosition: [-20, -40, 60],
			imageSize: [384,384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/RectDonut0.scad", ["p2328"], {
			cameraPosition: [-20, -40, 60],
			imageSize: [384,384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/FCHelper1.scad", ["p2336"], {
			cameraPosition: [-20, -40, 60],
			imageSize: [384,384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/NotebookDisc0.scad", ["p2339","p2380","p2381","p2382"], {
			cameraPosition: [ 20, -40, 40],
			imageSize: [384,384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/Hinge1.scad", ["p2386","p2387","p2388","p2401"], {
			cameraPosition: [ 20, -40, 20],
			imageSize: [384,384],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/panel/ReolinkBaseplate0.scad", ["p2394"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top   : [-40,-30, 30],
				bottom: [-40,-30,-30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/phone-holder/GenericInsert1.scad", [
			"p1705",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [40,-40,40],
			imageSize: [512,512],
			paletteSize: 128,
		}),	
		...multiOsdBuildRules("2023/phone-holder/GenericInsert2.scad", ["p2392","p2393"], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [40,-40,40],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/clip/FCSubClip0.scad", ["p2395","p2396","p2397","p2398","p2399"], {
			cameraPosition: [-40,-40,40],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p1858","p2402"
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 20,-40,-20],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p1849","p2403"
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 20,-40, 60],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/OvalNut0.scad", [
			"p2404"
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 20,-40, 40],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/DrywallWasher0.scad", [
			"p2405"
		], {
			cameraPosition: [ 20,-40, 40],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/DrywallWasher1.scad", [
			"p2411",
		], {
			openScadCmd: OPENSCAD202101_CMD, // Slower, but OpenSCAD 2024 fucks up when the spanner holes are added (p2409, p2411)
			cameraPosition: [ 20, 40, 40],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/wrench/SpannerWrench0.scad", [
			"p2412",
		], {
			cameraPosition: [-20,-40, 40],
			imageSize: [256,256],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/ThreadedGridbeamFoot1.scad", [
			"p2413", "p2415",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				default: [-20,-30, 60],
				//top: [-30,-40, 30],
				//bottom: [-30,-40, -30],
			},
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/ThreadedGridbeamFoot1.scad", [
			"p2421",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30,-20, 60],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/ThreadedGridbeamFoot1.scad", [
			"p2423",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30,-20, 30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/ThreadedGridbeamFoot2.scad", [
			"p2414", "p2420",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30,-40, 30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/gridbeam/NarrowBeam0.scad", [
			"p2416", "p2417", "p2419", "p2422", "p2424",
			"p2501", "p2502",
		], {
			cameraPosition: [-40, 40, 30],
			imageSize: [512, 512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/misc/RSAKeyHolder0.scad", [
			"p2428",
		], {
			cameraPosition: [ 40,-40, 40],
			imageSize: [256, 256],
			paletteSize: 63,
		}),
		...multiOsdBuildRules("2023/gridbeam/WireShelfPostAdapter0.scad", [
			"p2430",
		], {
			cameraPosition: [ 40,-40, 40],
			imageSize: [256, 256],
			paletteSize: 63,
		}),
		...multiOsdBuildRules("2023/gridbeam/HollowBeam0.scad", [
			"p2433",
			"p2441","p2442","p2443",
			"p2444","p2445","p2446","p2447","p2448","p2449","p2476"
		], {
			cameraPosition: [ 20,-40, 40],
			imageSize: [256, 256],
			paletteSize: 63,
		}),
		...multiOsdBuildRules("2023/french-cleat/FrenchCleat2.scad", [
			"p2435",
		], {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-30, 20,-15],
			imageSize: [512,512],
			paletteSize: 64
		}),
		...multiOsdBuildRules("2023/routing-template/GridbeamPanelRouterTemplate.scad", [
			"p2473", "p2500", "p2557", "p2558", "p2559", "p2560", "p2561", "p2562",
			"p2563", "p2564", "p2566",
		], {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-20, -40, 120],
			imageSize: [1024, 1024],
			paletteSize: 64
		}),
		...multiOsdBuildRules("2023/spacer/FlatheadRouterTemplateAdapter1.scad", [
			"p2474", "p2475",
		], {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-60, -60, 60],
			imageSize: [128, 128],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/gridbeam/Gridbeam2.scad", [
			"p2477",
		], {
			cameraPosition: [-40, -60, 60],
			imageSize: [256, 256],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/clip/RBClip0.scad", [
			"p2478", "p2479",
		], {
			// OpenSCAD 2021.01 in GUI mode seems to handle this just fine,
			// but in batch mode, CGAL fails on `target(s1).vertex()==target(s2).vertex()`.
			// This may have been due to over-insetting near rounded corners, which is addressed by RBClip0.2.
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-40, -60, 60],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/spacer/Spacer.scad", [
			"p1306", "p1610", "p2483",
		], {
			cameraPosition: [-40, -60, 60],
			imageSize: [256, 256],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/clip/CarriageBoltGridbeamClip0.scad", [
			"p2481", "p2482", "p2484",
		], {
			cameraPosition: [-40, -60, 60],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/terrarium/QManifold0.scad", [
			"p2486", "p2487",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-40, -60, 60],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/gridbeam/ThneedBlock1.scad", [
			"p2490", "p2491",
		], {
			cameraPositions: {
				front : [-40, -60,  60],
				back  : [-40,  60,  60],
				bottom: [-40, -60, -20],
			},
			imageSize: [512, 512],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/board-clip/PanelUConnector1.scad", [
			"p2493", "p2494", "p2495",
		], {
			cameraPosition: [-40, -60, 40],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/gridbeam/PanelCornerBracket1.scad", [
			"p2496",
		], {
			cameraPosition: [ 40, 40, 40],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/hook/LitterBucketHook0.scad", [
			"p2497",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 40, -40, 20],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiFromStlBuildRules({
			"p2498-from-stl": "urn:bitprint:RKKQ6SRM4M543NVR5TZNV5WXA43RJ3X5.JIES6WAHS5MG66I5OSFEJ7GDBJTR245NM2RIUHI",
			"p2499-from-stl": "urn:bitprint:OQJQGML4NRNGZGU72CQFLTBGKOWBORML.EX4PVBCF7TKPNOGDDWFZGS7PJWDBLB6EISQUALY",
		}, {
			openScadCmd: OPENSCAD202101_CMD,
			cameraPosition: [-15,-20, 20],
			imageSize: [256,256],
			paletteSize: 128
		}),
		...multiOsdBuildRules("2023/phone-holder/JetKVMHolder.scad", [
			"p2503-v0.2", "p2505", "p2506-v0.7",
		], {
			cameraPosition: [ 40, -40, 20],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/phone-holder/JetKVMHolder.scad", [
			"p2506-scad2024",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // 2021 generates bad manifolds
			cameraPosition: [ 40, -40, 20],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/togridpile/TGPDrawerBox0.scad", [
			"p2509",
		], {
			cameraPosition: [ 15, -40, 15],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/togridpile/TGPDrawerBox0.scad", [
			"p2550", "p2551",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // 2021 works but takes forever
			cameraPosition: [ 15, -40, 7.5],
			imageSize: [384, 384],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/misc/ButtonBlock0.scad", [
			"p2553", "p2554", "p2555", "p2556",
		], {
			cameraPosition: [ 15, -40, 80],
			imageSize: [512, 512],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/togridpile/P2565Like.scad", [
			"p2565",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD, // For speed
			cameraPositions: {
				top: [-30,-40, 30],
				bottom: [-30,-40, -30],
			},
			imageSize: [512, 512],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/stencil/LetterStencil1.scad", [
			"p2569", ...partIdRange("p", 2570, 2579),
			"p2607", "p2608", "p2609", "p2610", "p2611", "p2612",
		], {
			cameraPosition: [0,0,20],
			imageSize: [128, 128],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/spacer/P2567Like0.scad", [
			"p2567",
		], {
			cameraPosition: [-30,-20,60],
			imageSize: [256, 256],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/phone-holder/PhoneHolderInsert-v2.scad", [
			"p2601",
		], {
			cameraPosition: [40,-60,60],
			imageSize: [256, 256],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/board-clip/P2602Like0.scad", [
			"p2602", "p2603",
		], {
			cameraPosition: [-20,-40,10],
			imageSize: [256, 256],
			paletteSize: 63
		}),
		...multiOsdBuildRules("2023/togridpile/WireSpoolHolder0.scad", [
			"p2604", "p2605", "p2606",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-30,-40, 30],
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/gridbeam/HollowCornerBracket0.scad", [
			"p2613", "p2635", "p2636", "p2637",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				default: [-20,-40,-30],
				back   : [-20, 40, 30],
			},
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/pencil-holder/PencilHolder2.scad", [
			"p2615", "p2616",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top: [-40,-40, 90],
				bottom: [-40,-40, -40],
			},
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/wheel/FCWheel0.scad", [
			"p2617", "p2619",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [0, -40, 25],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/wheel/BoxWheel0.scad", [
			"p2618",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [0, -40, 25],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/wheel/WheelBox0.scad", [
			"p2620",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-40, -20, 40],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/wheel/FCWheelSpacer1.scad", [
			"p2621", "p2623",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [0, -40, 25],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/wheel/FCWheel1.scad", [
			"p2622",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [0, -40, 25],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/routing-template/DrillBitBushingJig3.scad", [
			"p1785", "p2624",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [20, -40, 20],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/routing-template/DrillBitBushingJigBread3.scad", [
			"p1786", "p2625",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [20, -20, 40],
			imageSize: [256, 256],
		}),
		...multiOsdBuildRules("2023/plug/Pludge0.scad", [
			"p2626",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-20, -20, 30],
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2631", "p2632", "p2634",
		], {
			// Using OpenSCAD 2026 because that's what I happen to have on Dellie
			// (I couldn't find archives of 2024.07.27!)
			openScadCmd: OPENSCAD20261031_CMD,
			cameraPositions: DEFAULT_THREADS2_TOP_BOTTOM_CAMERA_POSITIONS,
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/track/FCMiniRail0.scad", [
			"p2639",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60,-60, 60],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/TGx12.0.scad", [
			"p2641-alt", "p2642-alt",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60,-60, 60],
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/TGx12.0.scad", [
			"p2645-alt", "p2646-alt",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				bottom : [ 60, -60,-60],
				top    : [ 60, -60, 60],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/TGx12.0.scad", [
			"p2647-alt", "p2648", "p2649",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				// Try to match perspective of some other TOGridPile bins
				default: [-30,-40, 30],
				top2   : [-40,-20, 60],
				bottom : [-30,-40,-30],
				/*
				bottom : [ 60, -60,-60],
				top    : [ 60, -60, 60],
				*/
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		
		...multiOsdBuildRules("2023/togridpile/TGx12.0.scad", [
			"p2651", "p2652",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				// Try to match perspective of some other TOGridPile bins
				default: [-30,-40, 30],
				bottom : [-30,-40,-30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/TGx12.0.scad", [
			"p2655",
		], {
			// Weirdly, CSG handles this one, but Manifold does not!
			openScadCmd: OPENSCAD202101_CMD,
			cameraPositions: {
				// Try to match perspective of some other TOGridPile bins
				default: [-30,-40, 30],
				bottom : [-30,-40,-30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		
		...multiOsdBuildRules("2023/nut/BoltCleaner0.scad", [
			"p2650",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				default: [-30,-40, 30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2653"
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			//              [ -60,-120, 140] is DEFAULT_THREADS2_CAMERA_POSITION
			cameraPosition: [-120,  60, 140], // DEFAULT_THREADS2_CAMERA_POSITION but rotated 90 degrees
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/E3PoopCatcher0.scad", [
			"p2654", "p2656",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				// Try to match perspective of some other TOGridPile bins
				default: [-30,-40, 30],
				bottom : [-30,-40,-30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/MinCup0.scad", [
			"p2657",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				// Try to match perspective of some other TOGridPile bins
				default: [-30,-40, 30],
				bottom : [-30,-40,-30],
			},
			imageSize: [512,512],
			paletteSize: 128,
		}),
		...multiOsdBuildRules("2023/togridpile/P2658Like.scad", [
			"p2658", "p2661",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPositions: {
				top   : [-30,-40,  30],
				bottom: [-30,-40, -30],
			},
			imageSize: [512, 512],
		}),
		...multiOsdBuildRules("2023/experimental/Threads2.scad", [
			"p2663",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [ 60, 120, 90],
			imageSize: [512,512],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/track/MiniRail0.scad", [
			"p2665",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [-180,  90, 150],
			imageSize: [512,512],
			paletteSize: 64,
		}),
		...multiOsdBuildRules("2023/hook/RopeyHook0.scad", [
			"p2667",
		], {
			openScadCmd: OPENSCAD2024_MANIFOLD_CMD,
			cameraPosition: [  90, -90,  90],
			imageSize: [512,512],
			paletteSize: 64,
		}),
	},
});

if( import.meta.main ) {
	let args = Deno.args;
	const pass_args = [];
	for( const arg of args ) {
		if( arg == "--allow-scad-reruns" ) {
			scadRerunMode = "overwrite";
		} else if( arg == "--skip-scad-reruns" ) {
			scadRerunMode = "skip";
		} else {
			pass_args.push(arg)
		}
	}
	Deno.exit(await builder.processCommandLine(pass_args));
}

// Exported for make.io.test.ts (built-marker machinery):
export { mtimeWithBuiltMarkers, builtMarkerPath, run };
export { selectOpenscadCommand, fetchScadFileDirectives, verifyScadFileDirectives, getScadFileDirectivesChecker };
