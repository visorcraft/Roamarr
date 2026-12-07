import { describe, expect, it } from 'vitest';
import { MAP_TEXTURE_URL } from './mapsAssets';

describe('MAP_TEXTURE_URL', () => {
	it('points at the Blue Marble file on NASA\'s current image host', () => {
		const url = new URL(MAP_TEXTURE_URL);
		// eoimages.gsfc.nasa.gov stopped answering when NASA moved the archive to science.nasa.gov.
		expect(url.protocol).toBe('https:');
		expect(url.hostname).toBe('assets.science.nasa.gov');
		expect(url.pathname.endsWith('/world.topo.bathy.200412.3x5400x2700.jpg')).toBe(true);
	});
});
