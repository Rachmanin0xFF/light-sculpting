'use strict';

import {
    createFBO,
    createProgram,
    destroyFBO,
    fullscreenPass
} from './gl.js';
import {
    PoissonSolver
} from './poisson.js';
import {
    TransportLevel
} from './transporter.js';
import * as Shaders from './shaders.js';

/**
 * stepSize is the fraction of the (linearized) error removed per iteration. It means
 * the same thing at every resolution. The solver becomes unstable as it approaches 2.
 */
const DEFAULT_SCHEDULE = {
    stepSize: 0.1,
    iterations: 120
};

/**
 * Coarse-to-fine caustic engineering solver.
 *
 * Starts at low resolution, solves the transport problem to convergence,
 * upsamples the displacement field, and refines at the next resolution.
 */
export class CausticSolver {
    /**
     * @param {WebGL2RenderingContext} gl
     * @param {number} targetResolution - final resolution (must be power of 2)
     */
    constructor(gl, targetResolution) {
        this.gl = gl;
        this.targetResolution = targetResolution;

        // Compile all shader programs once
        this.programs = {
            copy: createProgram(gl, Shaders.fullscreenVert, Shaders.copyFrag),
            density: createProgram(gl, Shaders.fullscreenVert, Shaders.densityFrag),
            transport: createProgram(gl, Shaders.transportVert, Shaders.transportFrag),
            subtract: createProgram(gl, Shaders.fullscreenVert, Shaders.subtractFrag),
            gradient: createProgram(gl, Shaders.fullscreenVert, Shaders.gradientFrag),
            calculateFlow: createProgram(gl, Shaders.fullscreenVert, Shaders.calculateFlowFrag),
            divergence: createProgram(gl, Shaders.fullscreenVert, Shaders.divergenceFrag),
            updateDisplacements: createProgram(gl, Shaders.fullscreenVert, Shaders.updateDisplacementsFrag),
            upsampleNodes: createProgram(gl, Shaders.fullscreenVert, Shaders.upsampleNodesFrag),
            subtractMean: createProgram(gl, Shaders.fullscreenVert, Shaders.subtractMeanFrag),
            restrict: createProgram(gl, Shaders.fullscreenVert, Shaders.restrictFrag),
            smooth: createProgram(gl, Shaders.fullscreenVert, Shaders.smoothFrag),
            residual: createProgram(gl, Shaders.fullscreenVert, Shaders.residualFrag),
            correct: createProgram(gl, Shaders.fullscreenVert, Shaders.correctFrag),
            display: createProgram(gl, Shaders.fullscreenVert, Shaders.displayFrag),
            tonemap: createProgram(gl, Shaders.fullscreenVert, Shaders.tonemapFrag),
            displacementViz: createProgram(gl, Shaders.fullscreenVert, Shaders.displacementVizFrag),
            diffViz: createProgram(gl, Shaders.fullscreenVert, Shaders.diffVizFrag),
        };

        // Build Poisson solver hierarchy for the target resolution
        this.poissonSolver = new PoissonSolver(gl, this.programs, targetResolution);

        // Compute cascade levels: 8, 16, 32, ..., targetResolution
        this.cascadeLevels = [];
        for (let n = 8; n <= targetResolution; n *= 2) {
            this.cascadeLevels.push(n);
        }
        // Ensure the target resolution is included even if it's not a clean power of 2 from 8
        if (this.cascadeLevels[this.cascadeLevels.length - 1] !== targetResolution) {
            this.cascadeLevels.push(targetResolution);
        }

        this.aborted = false;
    }

    /**
     * Run the full coarse-to-fine cascade.
     *
     * @param {WebGLTexture} targetTexture - target image
     * @param {WebGLTexture} sourceTexture - source irradiance (uniform white if null)
     * @param {object} options
     * @param {function} options.onProgress - callback({ level, iteration, totalLevels, resolution })
     * @param {function} options.onLevelComplete - callback(transportLevel) for visualization
     * @param {object} options.schedule - { stepSize, iterations } applied at every level
     * @returns {Promise<{heightmapFBO, displacementTexture, finalLevel}>}
     */
    async solve(targetTexture, sourceTexture, options = {}) {
        const {
            onProgress = () => {},
                onLevelComplete = () => {},
                schedule = DEFAULT_SCHEDULE,
                targetScale = 1.0,
                transportGain = 1.0,
        } = options;

        this.aborted = false;
        let prevDisplacementTexture = null;
        let currentLevel = null;

        const totalLevels = this.cascadeLevels.length;
        const targets = this.buildTargetPyramid(targetTexture);

        for (let li = 0; li < totalLevels; li++) {
            if (this.aborted) break;

            const res = this.cascadeLevels[li];
            const iterations = schedule.iterations;
            const stepSize = schedule.stepSize * transportGain;

            console.log(`Cascade level ${li + 1}/${totalLevels}: ${res}x${res} (${iterations} iters, step=${stepSize})`);

            // Create transport level for this resolution
            currentLevel = new TransportLevel(
                this.gl, this.programs, res, this.poissonSolver
            );

            // Initialize displacement field
            if (prevDisplacementTexture) {
                currentLevel.initFromPrevious(prevDisplacementTexture);
            } else {
                currentLevel.initZero();
            }

            // Run iterations
            let lastYieldTime = performance.now();
            for (let i = 0; i < iterations; i++) {
                if (this.aborted) break;

                currentLevel.iterate(targets.get(res).texture, sourceTexture, stepSize, targetScale);

                // Yield to browser periodically for UI responsiveness
                const now = performance.now();
                if (now - lastYieldTime > 32) {
                    onProgress({
                        level: li,
                        resolution: res,
                        iteration: i,
                        totalIterations: iterations,
                        totalLevels,
                        transportLevel: currentLevel,
                    });
                    await new Promise(r => requestAnimationFrame(r));
                    lastYieldTime = performance.now();
                }
            }

            onLevelComplete(currentLevel);

            // Save displacement texture for next level's upsampling
            // (the texture is still valid even after we destroy other FBOs)
            prevDisplacementTexture = currentLevel.displacements.texture;

            // Destroy everything except displacements if there's a next level
            if (li < totalLevels - 1) {
                // We need to keep the displacement texture alive for upsampling.
                // Detach it from the FBO before destroying, then clean it up after
                // the next level reads it.
                const savedDispTex = currentLevel.displacements.texture;
                currentLevel.displacements.texture = null; // prevent destroyFBO from deleting it
                currentLevel.destroy();

                // Store ref so we can clean up after next level reads it
                prevDisplacementTexture = savedDispTex;
            }
        }

        for (const target of targets.values()) destroyFBO(this.gl, target);

        if (this.aborted) {
            if (currentLevel) currentLevel.destroy();
            return null;
        }

        // Recover the final heightmap
        const heightmapFBO = currentLevel.recoverHeightmap();

        return {
            heightmapFBO,
            displacementTexture: prevDisplacementTexture,
            finalLevel: currentLevel,
        };
    }

    /**
     * Average the target down to every cascade resolution, so coarse levels see the
     * mean of each cell instead of a few point samples.
     * @returns {Map<number, object>} resolution → FBO
     */
    buildTargetPyramid(targetTexture) {
        const targets = new Map();
        let source = targetTexture;
        let program = this.programs.copy;
        for (const res of [...this.cascadeLevels].reverse()) {
            const fbo = createFBO(this.gl, res, res, 'R32F', this.gl.LINEAR);
            fullscreenPass(this.gl, program, {
                map: source
            }, {}, fbo);
            targets.set(res, fbo);
            source = fbo.texture;
            program = this.programs.restrict;
        }
        return targets;
    }

    /**
     * Abort a running solve.
     */
    abort() {
        this.aborted = true;
    }

    destroy() {
        this.poissonSolver.destroy();
        // Programs are not destroyed here (could be reused)
    }
}