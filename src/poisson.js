'use strict';

import {
    createFBO,
    destroyFBO,
    fullscreenPass
} from './gl.js';

const COARSEST = 2;
const SMOOTHING_STEPS = 2;
const COARSEST_STEPS = 16;

/**
 * Geometric multigrid solver for  -∇²u = f  on the unit square with ∂u/∂n = 0.
 *
 * The Neumann problem only has a solution when f integrates to zero, and then only
 * up to a constant. solve() removes the mean of f, computed on the GPU by averaging
 * down to a 1x1 texture.
 *
 * Resolutions must be powers of two.
 */
export class PoissonSolver {
    /**
     * @param {WebGL2RenderingContext} gl
     * @param {object} programs - compiled shader programs
     * @param {number} maxResolution - the finest resolution to support
     */
    constructor(gl, programs, maxResolution) {
        this.gl = gl;
        this.programs = programs;

        const create = n => createFBO(gl, n, n, 'R32F', gl.LINEAR);

        // Coarsest first
        this.levels = [];
        for (let n = COARSEST; n <= maxResolution; n *= 2) {
            this.levels.push({
                resolution: n,
                u: create(n),
                uNext: create(n),
                f: create(n),
                residual: create(n),
            });
        }
        this.mean = create(1);
    }

    levelIndexForResolution(res) {
        const index = this.levels.findIndex(level => level.resolution === res);
        if (index < 0) throw new Error(`No Poisson level for resolution ${res}`);
        return index;
    }

    /**
     * Write input minus its mean to output.
     */
    removeMean(inputFBO, outputFBO, res) {
        let source = inputFBO;
        for (let i = this.levelIndexForResolution(res) - 1; i >= 0; i--) {
            this.restrict(source, this.levels[i].residual);
            source = this.levels[i].residual;
        }
        this.restrict(source, this.mean);

        fullscreenPass(this.gl, this.programs.subtractMean, {
            map: inputFBO.texture,
            mean: this.mean.texture
        }, {}, outputFBO);
    }

    /**
     * @param {object} inputFBO - the right-hand side f
     * @param {object} outputFBO - where to write u
     * @param {number} res - resolution of both
     * @param {number} cycles - number of V-cycles
     */
    solve(inputFBO, outputFBO, res, cycles = 3) {
        const top = this.levelIndexForResolution(res);
        this.removeMean(inputFBO, this.levels[top].f, res);
        this.clear(this.levels[top].u);

        for (let c = 0; c < cycles; c++) this.vCycle(top);

        fullscreenPass(this.gl, this.programs.copy, {
            map: this.levels[top].u.texture
        }, {}, outputFBO);
    }

    vCycle(index) {
        const level = this.levels[index];
        if (index === 0) {
            this.smooth(level, COARSEST_STEPS);
            return;
        }
        const coarse = this.levels[index - 1];

        this.smooth(level, SMOOTHING_STEPS);

        // The coarse grid solves for the remaining error, not for u itself
        fullscreenPass(this.gl, this.programs.residual, {
            u: level.u.texture,
            f: level.f.texture
        }, {
            resolution: level.resolution
        }, level.residual);
        this.restrict(level.residual, coarse.f);
        this.clear(coarse.u);
        this.vCycle(index - 1);

        fullscreenPass(this.gl, this.programs.correct, {
            u: level.u.texture,
            coarse: coarse.u.texture
        }, {}, level.uNext);
        this.swap(level);

        this.smooth(level, SMOOTHING_STEPS);
    }

    smooth(level, steps) {
        for (let i = 0; i < steps; i++) {
            fullscreenPass(this.gl, this.programs.smooth, {
                u: level.u.texture,
                f: level.f.texture
            }, {
                resolution: level.resolution
            }, level.uNext);
            this.swap(level);
        }
    }

    swap(level) {
        [level.u, level.uNext] = [level.uNext, level.u];
    }

    restrict(fineFBO, coarseFBO) {
        fullscreenPass(this.gl, this.programs.restrict, {
            map: fineFBO.texture
        }, {}, coarseFBO);
    }

    clear(fbo) {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.framebuffer);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
    }

    destroy() {
        for (const level of this.levels) {
            destroyFBO(this.gl, level.u);
            destroyFBO(this.gl, level.uNext);
            destroyFBO(this.gl, level.f);
            destroyFBO(this.gl, level.residual);
        }
        destroyFBO(this.gl, this.mean);
        this.levels = [];
    }
}
