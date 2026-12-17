'use strict';

import {
    createFBO,
    destroyFBO,
    createMSAAFBO,
    createGridVAO,
    destroyGridVAO,
    fullscreenPass,
    gridPass
} from './gl.js';

/**
 * Single-resolution transport solver. Represents one level of the coarse-to-fine cascade.
 *
 * Minimizes the H^-1 distance between the transported light and the target by
 * gradient descent over curl-free transport maps. Each iteration:
 *   1. Compute density (area change) from displacements
 *   2. Render caustics via displaced mesh rasterization + additive blending
 *   3. Residual: target - caustics, with its mean removed
 *   4. Neumann Poisson solve on the residual, then its gradient
 *   5. Pull the gradient back to the source plane
 *   6. Project onto curl-free fields with a second Neumann solve
 *   7. Step the displacements, with slight viscosity to stop the mesh folding
 *
 * Neumann conditions keep light inside the frame but let it slide along the edges.
 */
export class TransportLevel {
    /**
     * @param {WebGL2RenderingContext} gl
     * @param {object} programs - compiled shader programs
     * @param {number} resolution - grid resolution for this level
     * @param {PoissonSolver} poissonSolver - shared multigrid solver
     * @param {number} pixelDensity - supersampling factor for the lightmap
     */
    constructor(gl, programs, resolution, poissonSolver, pixelDensity = 8) {
        this.gl = gl;
        this.programs = programs;
        this.resolution = resolution;
        this.poissonSolver = poissonSolver;
        this.pixelDensity = pixelDensity;

        const res = resolution;
        const lpRes = res * pixelDensity;

        // Displacement field: (res+1) x (res+1), vertices at cell corners
        this.displacements = createFBO(gl, res + 1, res + 1, 'RGBA32F', gl.LINEAR);
        this.nextDisplacements = createFBO(gl, res + 1, res + 1, 'RGBA32F', gl.LINEAR);

        // Per-cell density (area compression ratio)
        this.densities = createFBO(gl, res, res, 'RGBA32F', gl.LINEAR);

        // Caustic lightmap: higher res with MSAA for smooth triangle rasterization
        this.lightmap = createMSAAFBO(gl, lpRes, lpRes, 'R32F', 16);

        // Successive 2x2 averages of the lightmap, ending at res x res
        this.lightmapMips = [];
        for (let n = lpRes / 2; n >= res; n /= 2) {
            this.lightmapMips.push(createFBO(gl, n, n, 'R32F', gl.LINEAR));
        }

        // Residual: target - lightmap, before and after removing the mean
        this.rawDifference = createFBO(gl, res, res, 'R32F', gl.LINEAR);
        this.difference = createFBO(gl, res, res, 'R32F', gl.LINEAR);

        // Poisson solution of the residual
        this.poissonResult = createFBO(gl, res, res, 'R32F', gl.LINEAR);

        // Node-centered vector fields
        this.gradient = createFBO(gl, res + 1, res + 1, 'RG32F', gl.LINEAR);
        this.flow = createFBO(gl, res + 1, res + 1, 'RG32F', gl.LINEAR);

        // Negated divergence, and the potential recovered from it
        this.divergence = createFBO(gl, res, res, 'R32F', gl.LINEAR);
        this.heightmap = createFBO(gl, res, res, 'R32F', gl.LINEAR);

        // Grid mesh for displaced rasterization
        this.grid = createGridVAO(gl, res);
    }

    /**
     * Initialize displacements by upsampling from a previous (coarser) level's texture.
     */
    initFromPrevious(prevDisplacementTexture) {
        fullscreenPass(this.gl, this.programs.upsampleNodes, {
                map: prevDisplacementTexture
            }, {
                resolution: this.resolution
            },
            this.displacements
        );
    }

    /**
     * Initialize displacements to zero.
     */
    initZero() {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.displacements.framebuffer);
        gl.viewport(0, 0, this.displacements.width, this.displacements.height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /**
     * Run one full solver iteration.
     * @param {WebGLTexture} targetTexture - target image, averaged down to this level's resolution
     * @param {WebGLTexture} sourceTexture - the source irradiance texture
     * @param {number} stepSize - fraction of the (linearized) error removed per iteration
     * @param {number} targetScale - multiplier applied to the target
     */
    iterate(targetTexture, sourceTexture, stepSize, targetScale = 1.0) {
        const gl = this.gl;
        const res = this.resolution;
        const progs = this.programs;

        // --- 1. Compute densities from displacement field ---
        fullscreenPass(gl, progs.density, {
                displacements: this.displacements.texture
            }, {
                resolution: res
            },
            this.densities
        );

        // --- 2. Render caustics (displaced mesh + additive blending) ---
        gridPass(gl, progs.transport, {
                displacements: this.displacements.texture,
                densities: this.densities.texture,
                source: sourceTexture,
            }, {
                resolution: res
            },
            this.lightmap, // MSAA FBO
            this.grid, {
                clear: true,
                blendAdditive: true
            }
        );
        // Resolve MSAA → readable texture, then average down to one value per cell
        this.lightmap.resolve();
        let light = this.lightmap;
        for (const mip of this.lightmapMips) {
            fullscreenPass(gl, progs.restrict, {
                map: light.texture
            }, {}, mip);
            light = mip;
        }

        // --- 3. Residual: target - current lightmap ---
        // Its mean is light that transport can't create or destroy, and a Neumann
        // problem is only solvable without it.
        fullscreenPass(gl, progs.subtract, {
                A: targetTexture,
                B: light.texture
            }, {
                targetScale
            },
            this.rawDifference
        );
        this.poissonSolver.removeMean(this.rawDifference, this.difference, res);

        // --- 4. Poisson solve on the residual, and its gradient ---
        this.poissonSolver.solve(this.difference, this.poissonResult, res);
        this.computeGradient(this.poissonResult);

        // --- 5. Pull the gradient back through the transport map ---
        fullscreenPass(gl, progs.calculateFlow, {
                gradient: this.gradient.texture,
                displacements: this.displacements.texture,
                densities: this.densities.texture,
            }, {
                resolution: res
            },
            this.flow
        );

        // --- 6. Helmholtz projection: keep the curl-free part of the flow ---
        this.computeDivergence(this.flow, 1.0);
        this.poissonSolver.solve(this.divergence, this.heightmap, res);
        this.computeGradient(this.heightmap);

        // --- 7. Update displacements (clip units are twice uv units) ---
        fullscreenPass(gl, progs.updateDisplacements, {
                displacements: this.displacements.texture,
                flow: this.gradient.texture
            }, {
                stepSize: 2.0 * stepSize
            },
            this.nextDisplacements
        );
        [this.displacements, this.nextDisplacements] = [this.nextDisplacements, this.displacements];
    }

    computeGradient(potential) {
        fullscreenPass(this.gl, this.programs.gradient, {
                map: potential.texture
            }, {
                resolution: this.resolution
            },
            this.gradient
        );
    }

    computeDivergence(field, scale) {
        fullscreenPass(this.gl, this.programs.divergence, {
                map: field.texture
            }, {
                resolution: this.resolution,
                scale
            },
            this.divergence
        );
    }

    /**
     * Recover the heightmap h whose gradient is the displacement field, with the
     * lens spanning [0, 1] and displacements measured in the same units.
     */
    recoverHeightmap() {
        this.computeDivergence(this.displacements, 0.5);
        this.poissonSolver.solve(this.divergence, this.heightmap, this.resolution, 10);
        return this.heightmap;
    }

    /**
     * Destroy all GPU resources for this level.
     */
    destroy() {
        const gl = this.gl;
        destroyFBO(gl, this.displacements);
        destroyFBO(gl, this.nextDisplacements);
        destroyFBO(gl, this.densities);
        this.lightmap.destroy();
        for (const mip of this.lightmapMips) destroyFBO(gl, mip);
        destroyFBO(gl, this.rawDifference);
        destroyFBO(gl, this.difference);
        destroyFBO(gl, this.poissonResult);
        destroyFBO(gl, this.gradient);
        destroyFBO(gl, this.flow);
        destroyFBO(gl, this.divergence);
        destroyFBO(gl, this.heightmap);
        destroyGridVAO(gl, this.grid);
    }
}