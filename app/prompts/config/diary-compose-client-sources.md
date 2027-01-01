

The client extracted and checked facts_from_chunks against that day's real conversation. Treat them all as sourced. The client tracks sources, so write normally if the summaries lack source_refs. Don't return no_entry for that. Set each paragraph's source_refs to an empty array. This overrides only the skill's citation requirement.