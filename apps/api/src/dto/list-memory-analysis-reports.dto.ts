import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsOptional, IsInt, Min, Max } from 'class-validator';

export class ListMemoryAnalysisReportsDto {
  @ApiProperty({ required: false, default: 20, minimum: 1, maximum: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  public limit?: number = 20;

  @ApiProperty({ required: false, default: 0, minimum: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100000)
  public offset?: number = 0;

  @ApiProperty({
    enum: ['memory_analysis', 'focus_area', 'long_term_goal', 'emotion', 'preference_signal', 'growth_signal'],
    required: false,
  })
  @IsOptional()
  @IsIn(['memory_analysis', 'focus_area', 'long_term_goal', 'emotion', 'preference_signal', 'growth_signal'])
  public type?: 'memory_analysis' | 'focus_area' | 'long_term_goal' | 'emotion' | 'preference_signal' | 'growth_signal';
}
